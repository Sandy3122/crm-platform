// M1-18c2: the Lead (API: Inquiry) forms in a real browser against a mocked API: create from the Contact's leads tab,
// edit (the Location), and the stage change with its lost reason. Every write asserts the request the browser actually
// sent: method, path, a UUID Idempotency-Key, the session's X-CSRF-Token, If-Match on the PATCH ONLY (the stage change
// has none: its fence is `expected_version` in the body) and the exact body. Then every refusal the forms can meet,
// keyboard, axe in light, dark and right-to-left, and privacy. Synthetic data only.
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
import {
  type Answer,
  contact,
  id,
  inquiry,
  json,
  list,
  location,
  mockApi,
  page1,
  refuse,
  slow,
  stage,
} from './support/synthetic';

const CONTACT = contact(1);
const NEW_ID = id('inquiry', 9);
const ONE = id('inquiry', 1);
const LEAD_PATH = `/leads/${ONE}`;
const TABS = `/contacts/${CONTACT.id}/leads`;
const MARINA = location();
const DEIRA = location({ id: id('location', 2), name: 'Test Location Deira' });
const SOURCE = { id: id('stage', 77), key: 'insta', label: 'Test Instagram campaign', category: 'meta_ads', retired_at: null, version: 1 };
const RETIRED_SOURCE = { ...SOURCE, id: id('stage', 78), label: 'Test old source', retired_at: '2030-01-01T00:00:00.000Z' };
const OPEN = stage(1, 'open', 'Test new');
const WON = stage(2, 'won', 'Test won');
const LOST = stage(3, 'lost', 'Test lost');
const OPEN2 = stage(4, 'open', 'Test contacted');
const RETIRED = { ...stage(5, 'open', 'Test retired stage'), retired_at: '2030-01-01T00:00:00.000Z' };
const STAGES = list([OPEN, WON, LOST, OPEN2, RETIRED]);
const REASON = lostReason(1, 'Test too expensive');
const REASON2 = lostReason(2, 'Test chose another clinic');

const KNOWN = { '/v1/locations': page1([MARINA, DEIRA]), '/v1/inquiry-stages': STAGES, '/v1/inquiry-lost-reasons': list([REASON, REASON2]) };

/** The Contact's leads tab: a list answer, plus the create (POST) and the new record. */
function tab(replies: Answer[] = [], over: Record<string, Answer> = {}, c = CONTACT) {
  const writes = recordWrites(byMethod({ GET: page1([inquiry(1)]), POST: json({ id: NEW_ID, version: 1 }, 201) }), replies);
  return {
    writes,
    handlers: {
      ...KNOWN,
      '/v1/contacts/:id': json(c),
      '/v1/contacts/:id/inquiries': page1([inquiry(1)]),
      '/v1/inquiry-sources': list([SOURCE, RETIRED_SOURCE]),
      '/v1/inquiries': writes,
      '/v1/inquiries/:id': etagged(inquiry(9, { version: 1 }), '"1"'),
      ...over,
    } as Record<string, Answer>,
  };
}

/** One Lead the way the server keeps it: a version, an If-Match check on the PATCH and a version check on the stage. */
function store(start: { loc?: string; stage?: string; version?: number; outcome?: 'open' | 'won' | 'lost' } = {}, replies: Answer[] = []) {
  const state = { loc: start.loc ?? MARINA.id, stage: start.stage ?? OPEN.id, version: start.version ?? 2, outcome: start.outcome ?? 'open' };
  const read = () => inquiry(1, { location_id: state.loc, stage_id: state.stage, version: state.version, outcome: state.outcome });
  const answer = recordWrites((route) => {
    const req = route.request();
    if (req.method() === 'GET') return etagged(read(), `"${state.version}"`)(route);
    const isStage = req.url().endsWith('/stage');
    const body = req.postDataJSON() as Record<string, unknown>;
    if (isStage ? body.expected_version !== undefined && body.expected_version !== state.version : req.headers()['if-match'] !== `"${state.version}"`)
      return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
    if (isStage) {
      state.stage = body.stage_id as string;
      state.outcome = state.stage === WON.id ? 'won' : state.stage === LOST.id ? 'lost' : 'open';
    } else if (body.location_id) state.loc = body.location_id as string;
    state.version += 1;
    return json({ id: ONE, version: state.version })(route);
  }, replies);
  return Object.assign(answer, { state });
}

async function openNew(page: Page) {
  await page.goto(TABS);
  await page.getByRole('button', { name: 'New lead' }).click();
  const sheet = page.getByRole('dialog', { name: 'New lead' });
  await expect(sheet.getByRole('button', { name: 'Create lead' })).toBeVisible();
  return sheet;
}
const openEdit = async (page: Page) => {
  await page.goto(LEAD_PATH);
  await page.getByRole('main').getByRole('button', { name: 'Edit lead' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit lead' });
  await expect(sheet.getByRole('button', { name: 'Save changes' })).toBeVisible();
  return sheet;
};
const openStage = async (page: Page) => {
  await page.goto(LEAD_PATH);
  await page.getByRole('main').getByRole('button', { name: 'Change stage' }).click();
  const sheet = page.getByRole('dialog', { name: 'Change stage' });
  await expect(sheet.getByRole('button', { name: /New stage$/ })).toBeVisible();
  return sheet;
};

test.describe('create (from the Contact’s leads tab)', () => {
  test('the request sent is a POST with the contact and the Location; no patient kind, no attribution ids; the new lead opens', async ({ page }) => {
    const t = tab();
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    // the contact's Location is preselected
    await expect(sheet.getByRole('button', { name: /Location$/ })).toContainText('Test Location Marina');
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    await expect(page.getByText('Lead created')).toBeVisible();
    expect(t.writes.sent).toHaveLength(1);
    expectWrite(t.writes.sent[0], { method: 'POST', path: '/v1/inquiries', body: { contact_id: CONTACT.id, location_id: MARINA.id } });
    const body = t.writes.sent[0]?.body as Record<string, unknown>;
    for (const forbidden of ['patient_kind', 'campaign_id', 'adset_id', 'ad_id', 'form_id', 'organic', 'provenance', 'first_touch_at', 'assignee_membership_id', 'custom_fields'])
      expect(Object.keys(body)).not.toContain(forbidden);
  });

  test('a chosen Location, source category and source are sent; a retired source is not offered', async ({ page }) => {
    const t = tab();
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await chooseOption(page, sheet, 'Source category \\(optional\\)', 'Website');
    await sheet.getByRole('button', { name: /Source \(optional\)$/ }).click();
    await expect(page.getByRole('option', { name: 'Test old source' })).toHaveCount(0);
    await page.getByRole('option', { name: 'Test Instagram campaign' }).click();
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(page.getByText('Lead created')).toBeVisible();
    expectWrite(t.writes.sent[0], {
      method: 'POST',
      path: '/v1/inquiries',
      body: { contact_id: CONTACT.id, location_id: DEIRA.id, source_category: 'website', source_id: SOURCE.id },
    });
  });

  test('a source alone sends its own category with it', async ({ page }) => {
    const t = tab();
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await chooseOption(page, sheet, 'Source \\(optional\\)', 'Test Instagram campaign');
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(page.getByText('Lead created')).toBeVisible();
    expectWrite(t.writes.sent[0], {
      method: 'POST',
      path: '/v1/inquiries',
      body: { contact_id: CONTACT.id, location_id: MARINA.id, source_category: 'meta_ads', source_id: SOURCE.id },
    });
  });

  test('409 record_merged names where the contact went: a link to it, from the form’s message', async ({ page }) => {
    const survivor = id('contact', 2);
    const t = tab([mergedRefusal(survivor)]);
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(sheet.getByRole('alert')).toContainText('merged into another one');
    await expect(sheet.getByRole('link', { name: 'Open the contact it was merged into' })).toHaveAttribute('href', `/contacts/${survivor}`);
    await expect(sheet.getByRole('button', { name: 'Create lead' })).toHaveCount(0);
  });

  test('no Location: words under the field, focus there, nothing sent', async ({ page }) => {
    const t = tab([], {}, contact(1, { location_id: null as unknown as string }));
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(sheet.getByText('Pick a Location.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Location$/ })).toBeFocused();
    expect(t.writes.sent).toHaveLength(0);
    await chooseOption(page, sheet, 'Location', 'Test Location Marina');
    await expect(sheet.getByText('Pick a Location.')).toHaveCount(0);
  });

  test('sources refused: said in words, the category still works and the lead can be created', async ({ page }) => {
    const t = tab([], { '/v1/inquiry-sources': refuse(403, 'forbidden', 'Forbidden') });
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await expect(sheet.getByText('The list of sources could not be loaded')).toBeVisible();
    await chooseOption(page, sheet, 'Source category \\(optional\\)', 'Walk-in');
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(page.getByText('Lead created')).toBeVisible();
    expectWrite(t.writes.sent[0], { method: 'POST', path: '/v1/inquiries', body: { contact_id: CONTACT.id, location_id: MARINA.id, source_category: 'walk_in' } });
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const t = tab();
    t.handlers['/v1/inquiries'] = recordWrites(byMethod({ GET: page1([]), POST: slow(600, json({ id: NEW_ID, version: 1 }, 201)) }));
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await sheet.getByRole('button', { name: 'Create lead' }).dblclick();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expect((t.handlers['/v1/inquiries'] as ReturnType<typeof recordWrites>).sent).toHaveLength(1);
  });

  test('keyboard: Enter opens, Tab reaches the fields, Escape closes and gives focus back, Enter sends', async ({ page }) => {
    const t = tab();
    await mockApi(page, t.handlers);
    await page.goto(TABS);
    const open = page.getByRole('button', { name: 'New lead' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'New lead' });
    await expect(sheet.getByRole('button', { name: 'Create lead' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();
    expect(t.writes.sent).toHaveLength(0);
    await page.keyboard.press('Enter');
    await sheet.getByRole('button', { name: /Location$/ }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(sheet.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(sheet.getByRole('button', { name: 'Create lead' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean; field?: string }[] = [
    { name: '400 field error on the Location', reply: fieldProblem(400, [{ field: 'location_id', code: 'unknown' }]), words: /This choice is not available/, field: 'Location' },
    { name: '422 field error on the source', reply: fieldProblem(422, [{ field: 'source_id', code: 'unknown' }]), words: /This choice is not available/, field: 'Source \\(optional\\)' },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '409 record_merged locks the form', reply: refuse(409, 'record_merged', 'x'), words: /merged into another one/, locked: true },
    { name: '410 locks the form', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '409 inquiry_stage_retired has its own words here (no stage field)', reply: refuse(409, 'inquiry_stage_retired', 'x'), words: /no open starting stage/ },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: said in words, the choices are kept`, async ({ page }) => {
      const t = tab([r.reply]);
      await mockApi(page, t.handlers);
      const sheet = await openNew(page);
      await chooseOption(page, sheet, 'Source category \\(optional\\)', 'Website');
      await sheet.getByRole('button', { name: 'Create lead' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      if (r.field) await expect(sheet.getByRole('button', { name: new RegExp(`${r.field}$`) })).toBeFocused();
      else await expect(sheet.getByRole('alert')).toBeFocused();
      await expect(sheet.getByRole('button', { name: /Source category \(optional\)$/ })).toContainText('Website');
      expect(t.writes.sent).toHaveLength(1);
      if (r.locked) {
        await expect(sheet.getByRole('button', { name: 'Create lead' })).toHaveCount(0);
        await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
      }
    });
  }

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const t = tab([tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, t.handlers);
    const sheet = await openNew(page);
    await sheet.getByRole('button', { name: 'Create lead' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(t.writes.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });
});

test.describe('edit (the Location)', () => {
  test('the request sent is a PATCH with If-Match and only the Location; nothing else is offered', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openEdit(page);
    await expect(sheet.getByText(/assignee|custom/i)).toHaveCount(0);
    await expect(sheet.getByText('Other details cannot be edited here.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Location$/ })).toContainText('Test Location Marina');
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Lead saved')).toBeVisible();
    await expect(page.getByText('Test Location Deira')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/inquiries/${ONE}`, ifMatch: '"2"', body: { location_id: DEIRA.id } });
  });

  test('nothing changed: told so, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openEdit(page);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
  });

  test('412: Reload keeps a touched Location; saving again uses the new version and a new key', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    rec.state.version = 3; // someone else saved first
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Location$/ })).toContainText('Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'PATCH', path: `/v1/inquiries/${ONE}`, ifMatch: '"3"', body: { location_id: DEIRA.id } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  test('428 (only a mocked server can answer it): said in words, the choice is kept', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"') }), [refuse(428, 'precondition_required', 'If-Match header required')]);
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('could not be checked against the saved version');
    await expect(sheet.getByRole('button', { name: /Location$/ })).toContainText('Test Location Deira');
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '400 field error', reply: fieldProblem(400, [{ field: 'location_id', code: 'unknown' }]), words: /This choice is not available/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '409 record_merged', reply: refuse(409, 'record_merged', 'x'), words: /merged into another one/, locked: true },
    { name: '410', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
  ];
  for (const r of refusals) {
    test(`${r.name} on save: said in words${r.locked ? ', the form is locked with Close only' : ''}`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"') }), [r.reply]);
      await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
      const sheet = await openEdit(page);
      await chooseOption(page, sheet, 'Location', 'Test Location Deira');
      await sheet.getByRole('button', { name: 'Save changes' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      if (r.locked) {
        await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
        await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
      }
    });
  }
});

test.describe('change stage', () => {
  test('an open stage: the request sent is a POST with the stage and expected_version, no If-Match, no reason', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    await expect(sheet.getByRole('button', { name: /Lost reason/ })).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Stage changed')).toBeVisible();
    await expect(page.getByText('Test contacted')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/inquiries/${ONE}/stage`, body: { stage_id: OPEN2.id, expected_version: 2 } });
  });

  test('the current stage and retired stages are not offered', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await sheet.getByRole('button', { name: /New stage$/ }).click();
    await expect(page.getByRole('option', { name: 'Test new', exact: true })).toHaveCount(0);
    await expect(page.getByRole('option', { name: 'Test retired stage' })).toHaveCount(0);
    await expect(page.getByRole('option')).toHaveCount(3);
  });

  test('a lost stage needs a lost reason: refused in the form, then sent with the reason', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test lost');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(sheet.getByText('Pick a reason for losing this lead.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Lost reason$/ })).toBeFocused();
    expect(rec.sent).toHaveLength(0);
    await chooseOption(page, sheet, 'Lost reason', 'Test too expensive');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(page.getByText('Stage changed')).toBeVisible();
    expectWrite(rec.sent[0], {
      method: 'POST',
      path: `/v1/inquiries/${ONE}/stage`,
      body: { stage_id: LOST.id, lost_reason_id: REASON.id, expected_version: 2 },
    });
  });

  test('switching from a lost stage to an open one never sends the reason', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test lost');
    await chooseOption(page, sheet, 'Lost reason', 'Test too expensive');
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(page.getByText('Stage changed')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/inquiries/${ONE}/stage`, body: { stage_id: OPEN2.id, expected_version: 2 } });
  });

  test('no stage picked: words under the field, focus there, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(sheet.getByText('Pick a stage.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /New stage$/ })).toBeFocused();
    expect(rec.sent).toHaveLength(0);
  });

  test('a closed lead can be moved to an open stage (this reopens it)', async ({ page }) => {
    const rec = store({ stage: LOST.id, outcome: 'lost' });
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await expect(sheet.getByText('Moving a closed lead to an open stage reopens it.')).toBeVisible();
    await chooseOption(page, sheet, 'New stage', 'Test new');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(page.getByText('Stage changed')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/inquiries/${ONE}/stage`, body: { stage_id: OPEN.id, expected_version: 2 } });
  });

  test('412: Reload reads the record again and the next send carries the new version', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    rec.state.version = 3; // someone else saved first
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    expect(rec.sent[0]?.headers['if-match']).toBeUndefined();
    expect((rec.sent[0]?.body as { expected_version: number }).expected_version).toBe(2);
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /New stage$/ })).toContainText('Test contacted');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(page.getByText('Stage changed')).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'POST', path: `/v1/inquiries/${ONE}/stage`, body: { stage_id: OPEN2.id, expected_version: 3 } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '422 lost_reason_required (from the server)', reply: refuse(422, 'lost_reason_required', 'x'), words: /Pick a reason for losing it/ },
    { name: '422 lost_reason_not_allowed', reply: refuse(422, 'lost_reason_not_allowed', 'x'), words: /A reason applies only to a lost stage/ },
    { name: '409 inquiry_stage_retired', reply: refuse(409, 'inquiry_stage_retired', 'x'), words: /This stage is retired/ },
    { name: '422 field error on the stage', reply: fieldProblem(422, [{ field: 'stage_id', code: 'unknown' }]), words: /This choice is not available/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410 locks the form', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '428 (mocked)', reply: refuse(428, 'precondition_required', 'x'), words: /could not be checked against the saved version/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: said in words, the choice is kept`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"') }), [r.reply]);
      await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
      const sheet = await openStage(page);
      await chooseOption(page, sheet, 'New stage', 'Test contacted');
      await sheet.getByRole('button', { name: 'Change stage' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      await expect(sheet.getByRole('button', { name: /New stage$/ })).toContainText('Test contacted');
      if (r.locked) await expect(sheet.getByRole('button', { name: 'Change stage' })).toHaveCount(0);
    });
  }

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"') }), [tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(rec.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"'), POST: slow(600, json({ id: ONE, version: 3 })) }));
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    await sheet.getByRole('button', { name: 'Change stage' }).dblclick();
    await expect(sheet).toHaveCount(0);
    expect(rec.sent).toHaveLength(1);
  });

  test('stages refused: said in words, nothing can be sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiry-stages': refuse(403, 'forbidden', 'Forbidden'), '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    await page.goto(LEAD_PATH);
    await page.getByRole('main').getByRole('button', { name: 'Change stage' }).click();
    const sheet = page.getByRole('dialog', { name: 'Change stage' });
    await expect(sheet.getByText('The stages could not be loaded')).toBeVisible();
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    expect(rec.sent).toHaveLength(0);
  });

  test('lost reasons refused: said in words, an open stage still works', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiry-lost-reasons': refuse(403, 'forbidden', 'Forbidden'), '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openStage(page);
    await chooseOption(page, sheet, 'New stage', 'Test lost');
    await expect(sheet.getByText('The lost reasons could not be loaded')).toBeVisible();
    await chooseOption(page, sheet, 'New stage', 'Test contacted');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(page.getByText('Stage changed')).toBeVisible();
  });
});

test.describe('privacy', () => {
  test('nothing from the forms is in the address, the title or storage; after clearClientState nothing remains', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(inquiry(1), '"2"') }), [refuse(401, 'unauthenticated', 'Authentication required')]);
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    expect(page.url()).not.toContain('Deira');
    expect(await page.title()).not.toContain('Deira');
    expect(await storageText(page)).not.toContain('Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(ONE));
    expect(await page.content()).not.toContain('Test Location Deira');
    await page.goto(LEAD_PATH);
    await page.getByRole('main').getByRole('button', { name: 'Edit lead' }).click();
    await expect(page.getByRole('dialog').getByRole('button', { name: /Location$/ })).toContainText('Test Location Marina');
  });
});

test.describe('accessibility and looks', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the create sheet (empty, error, locked after a merge)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const t = tab([refuse(409, 'record_merged', 'x')], {}, contact(1, { location_id: null as unknown as string }));
        const rec = store();
        await mockApi(page, { ...t.handlers, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec });
        await page.goto(TABS, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('section button').first().click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('button[type="submit"]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-new-empty-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"], [data-invalid]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-new-error-${scheme}-${dir}`);
        await sheet.getByRole('button').filter({ hasText: /Location$/ }).click();
        await page.getByRole('option').first().click();
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-new-locked-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the edit sheet (field error, 412 state, pending)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const rec = store({}, [fieldProblem(400, [{ field: 'location_id', code: 'unknown' }])]);
        await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
        await page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').first().click();
        const sheet = page.getByRole('dialog');
        await sheet.getByRole('button', { name: /Location$/ }).click();
        await page.getByRole('option').nth(1).click();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-edit-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[data-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `lead-edit-error-${scheme}-${dir}`);
        rec.state.version = 5; // someone else saved first
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toContainText('Someone else saved this record first');
        await expectNoSeriousViolations(page);
        await shot(page, `lead-edit-412-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('axe dark rtl: the stage sheet with a lost reason and with an error', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'dark', 'rtl');
    const rec = store();
    await mockApi(page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    await page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
    await page.getByRole('main').getByRole('button', { name: /Change stage/ }).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: /New stage$/ }).click();
    await page.getByRole('option', { name: 'Test lost' }).click();
    await expectNoSeriousViolations(page);
    await sheet.locator('button[type="submit"]').click();
    await expect(sheet.locator('[aria-invalid="true"], [data-invalid]').first()).toBeVisible();
    await expectNoSeriousViolations(page);
    await shot(page, 'lead-stage-error-dark-rtl');
    await context.close();
  });

  test('looks: the stage sheet in light, left to right, at desktop width (screenshots for review)', async ({ browser }) => {
    const wide = await themedPage(browser, 'light', 'ltr');
    const rec = store({ outcome: 'won', stage: WON.id });
    await mockApi(wide.page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/contacts/:id': json(CONTACT) });
    await wide.page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
    await wide.page.getByRole('main').getByRole('button', { name: 'Change stage' }).click();
    // the page's one main action is the default (filled) button; the others are outlines
    await expect(wide.page.getByRole('main').getByRole('button', { name: 'Change stage' })).toHaveClass(/gradient-accent/);
    const sheet = wide.page.getByRole('dialog', { name: 'Change stage' });
    await expectNoSeriousViolations(wide.page);
    await shot(wide.page, 'lead-stage-light-ltr');
    await chooseOption(wide.page, sheet, 'New stage', 'Test lost');
    await sheet.getByRole('button', { name: 'Change stage' }).click();
    await expect(sheet.getByText('Pick a reason for losing this lead.')).toBeVisible();
    await expect(sheet.getByRole('button', { name: /Lost reason/ })).toBeFocused(); // so the screenshot shows the ring
    await expectNoSeriousViolations(wide.page);
    await shot(wide.page, 'lead-stage-error-light-ltr');
    await wide.context.close();
  });

  test('looks: the stage sheet and the create sheet on a 390 px phone', async ({ browser }) => {
    const phone = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    const rec = store();
    await mockApi(phone.page, { ...KNOWN, '/v1/inquiries/:id': rec, '/v1/inquiries/:id/stage': rec, '/v1/contacts/:id': json(CONTACT) });
    await phone.page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
    await phone.page.getByRole('main').getByRole('button', { name: 'Change stage' }).click();
    const sheet = phone.page.getByRole('dialog', { name: 'Change stage' });
    await expect(sheet.getByRole('button', { name: 'Change stage' })).toBeInViewport();
    expect((await sheet.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'lead-stage-phone');
    await phone.context.close();
  });
});

