// M1-18c2: the Activity (API: Task) forms in a real browser against a mocked API: create from the Activities list, a
// Contact's tab and a Lead's page; edit; complete (with an optional note), reopen and cancel (a confirm dialog). Every
// write asserts the request the browser actually sent: method, path, a UUID Idempotency-Key, the session's X-CSRF-Token,
// If-Match on the PATCH ONLY (complete, reopen and cancel carry `expected_version` in the body instead) and the exact
// body. Due times are typed on the Location's clock and sent as UTC instants. Then every refusal, the confirm dialog,
// keyboard, axe in light, dark and right-to-left, and privacy. Synthetic data only.
import type { Page } from '@playwright/test';
import { byMethod, etagged, expect, expectWrite, recordWrites, type Sent, test } from './fixtures';
import {
  chooseOption,
  DIRS,
  expectNoSeriousViolations,
  fieldProblem,
  mergedRefusal,
  SCHEMES,
  shot,
  storageText,
  themedPage,
  tooMany,
} from './support/forms';
import { type Answer, contact, id, inquiry, json, location, mockApi, page1, refuse, slow, task } from './support/synthetic';

const CONTACT = contact(1);
const LEAD = inquiry(1);
const MARINA = location(); // Asia/Dubai, UTC+4
const DEIRA = location({ id: id('location', 2), name: 'Test Location Deira', country_code: 'IN', time_zone: 'Asia/Kolkata', phone_country: 'IN' }); // UTC+5:30
const LONDON = location({ id: id('location', 3), name: 'Test Location London', country_code: 'GB', time_zone: 'Europe/London', phone_country: 'GB' });
const ONE = id('task', 1);
const NEW_ID = id('task', 9);
const PATH = `/activities/${ONE}`;
const KNOWN = { '/v1/locations': page1([MARINA, DEIRA, LONDON]), '/v1/contacts/:id': json(CONTACT), '/v1/inquiries/:id': etagged(LEAD, '"1"') };

/** One Activity the way the server keeps it: a version, If-Match on the PATCH, `expected_version` on the actions. */
function store(
  start: { version?: number; state?: 'open' | 'done' | 'cancelled'; title?: string | null; loc?: string | null; due?: string | null } = {},
  replies: Answer[] = [],
) {
  const state = {
    version: start.version ?? 2,
    state: start.state ?? 'open',
    title: start.title === undefined ? 'Test activity 1' : start.title,
    loc: start.loc === undefined ? MARINA.id : start.loc,
    due: start.due === undefined ? '2030-03-11T05:00:00.000Z' : start.due,
    note: null as string | null,
  };
  const read = () =>
    task(1, {
      version: state.version,
      state: state.state,
      title: state.title,
      location_id: state.loc,
      due_at: state.due,
      completion_note: state.note,
      done_at: state.state === 'done' ? '2030-03-05T08:00:00.000Z' : null,
      cancelled_at: state.state === 'cancelled' ? '2030-03-05T08:00:00.000Z' : null,
    });
  const answer = recordWrites((route) => {
    const req = route.request();
    if (req.method() === 'GET') return etagged(read(), `"${state.version}"`)(route);
    const url = req.url();
    const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
    const stale = (v: unknown) => v !== undefined && v !== state.version;
    const wrong = fieldProblem(400, [{ field: 'state', code: 'invalid_transition' }]);
    if (url.endsWith('/complete')) {
      if (stale(body.expected_version)) return refuse(412, 'precondition_failed', 'x')(route);
      if (state.state !== 'open') return wrong(route);
      state.state = 'done';
      state.note = (body.note as string) ?? null;
    } else if (url.endsWith('/cancel')) {
      if (stale(body.expected_version)) return refuse(412, 'precondition_failed', 'x')(route);
      if (state.state !== 'open') return wrong(route);
      state.state = 'cancelled';
    } else if (url.endsWith('/reopen')) {
      if (stale(body.expected_version)) return refuse(412, 'precondition_failed', 'x')(route);
      if (state.state === 'open') return wrong(route);
      state.state = 'open';
      state.note = null;
    } else {
      if (req.headers()['if-match'] !== `"${state.version}"`) return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
      if ('title' in body) state.title = body.title as string | null;
      if ('location_id' in body) state.loc = body.location_id as string | null;
      if ('due_at' in body) state.due = body.due_at as string | null;
    }
    state.version += 1;
    return json({ id: ONE, version: state.version })(route);
  }, replies);
  return Object.assign(answer, { state });
}
const handlers = (rec: Answer): Record<string, Answer> => ({
  ...KNOWN,
  '/v1/tasks/:id': rec,
  '/v1/tasks/:id/complete': rec,
  '/v1/tasks/:id/cancel': rec,
  '/v1/tasks/:id/reopen': rec,
});

/** The create side: the list, a Contact's tab, a Lead's page. */
function creating(replies: Answer[] = [], over: Record<string, Answer> = {}) {
  const writes = recordWrites(byMethod({ GET: page1([task(2)]), POST: json({ id: NEW_ID, version: 1 }, 201) }), replies);
  return {
    writes,
    handlers: {
      ...KNOWN,
      '/v1/tasks': writes,
      '/v1/contacts/:id/tasks': page1([task(2)]),
      '/v1/tasks/:id': etagged(task(9, { title: 'Test activity New', version: 1 }), '"1"'),
      ...over,
    } as Record<string, Answer>,
  };
}
const openNewOnList = async (page: Page) => {
  await page.goto('/activities');
  await page.getByRole('main').getByRole('button', { name: 'New activity' }).click();
  const sheet = page.getByRole('dialog', { name: 'New activity' });
  await expect(sheet.getByLabel('Title')).toBeVisible();
  return sheet;
};
const openNewOnTab = async (page: Page) => {
  await page.goto(`/contacts/${CONTACT.id}/activities`);
  await page.getByRole('main').getByRole('button', { name: 'New activity' }).click();
  const sheet = page.getByRole('dialog', { name: 'New activity' });
  await expect(sheet.getByLabel('Title')).toBeVisible();
  return sheet;
};
const openEdit = async (page: Page) => {
  await page.goto(PATH);
  await page.getByRole('main').getByRole('button', { name: 'Edit activity' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit activity' });
  await expect(sheet.getByRole('button', { name: 'Save changes' })).toBeVisible();
  return sheet;
};
const openComplete = async (page: Page) => {
  await page.goto(PATH);
  await page.getByRole('main').getByRole('button', { name: 'Complete activity' }).click();
  const sheet = page.getByRole('dialog', { name: 'Complete activity' });
  await expect(sheet.getByLabel(/^Note/)).toBeVisible();
  return sheet;
};

test.describe('create', () => {
  test('from the Activities list: it stands alone; All Locations is sent as null; the new activity opens', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    const sheet = await openNewOnList(page);
    await expect(sheet.getByText('It is not tied to a contact or lead')).toBeVisible();
    await sheet.getByLabel('Title').fill('  Test call back  ');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    await expect(page.getByText('Activity created')).toBeVisible();
    expect(c.writes.sent).toHaveLength(1);
    expectWrite(c.writes.sent[0], { method: 'POST', path: '/v1/tasks', body: { title: 'Test call back', location_id: null } });
    expect(Object.keys(c.writes.sent[0]?.body as object)).not.toContain('type_code'); // the default (manual) stays the server's
  });

  test('from a Contact’s tab: the contact is fixed, its Location is preselected, the due time is on the Location’s clock; the row appears and the page stays', async ({ page }) => {
    const c = creating();
    const rows: unknown[] = [task(2)];
    c.handlers['/v1/contacts/:id/tasks'] = (route) => page1(rows)(route);
    c.writes.sent.length = 0;
    await mockApi(page, c.handlers);
    const sheet = await openNewOnTab(page);
    await expect(sheet.getByRole('button', { name: /Location$/ })).toContainText('Test Location Marina');
    await expect(sheet.getByText('Time on the clock of Gulf Standard Time.')).toBeVisible();
    await sheet.getByLabel('Title').fill('Test follow up');
    await sheet.getByLabel(/^Due/).fill('2030-03-12T10:30');
    rows.push(task(3, { title: 'Test follow up' }));
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Activity created')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/contacts/${CONTACT.id}/activities$`));
    await expect(page.getByRole('link', { name: /Test follow up/ })).toBeVisible();
    expectWrite(c.writes.sent[0], {
      method: 'POST',
      path: '/v1/tasks',
      body: { title: 'Test follow up', contact_id: CONTACT.id, location_id: MARINA.id, due_at: '2030-03-12T06:30:00.000Z' },
    });
    await expect(page.getByRole('button', { name: 'New activity' })).toBeFocused();
  });

  test('from a Lead’s page: only the lead is sent (the server brings its contact)', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    await page.goto(`/leads/${LEAD.id}`);
    await page.getByRole('main').getByRole('button', { name: 'New activity' }).click();
    const sheet = page.getByRole('dialog', { name: 'New activity' });
    await sheet.getByLabel('Title').fill('Test lead call');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expectWrite(c.writes.sent[0], { method: 'POST', path: '/v1/tasks', body: { title: 'Test lead call', inquiry_id: LEAD.id, location_id: MARINA.id } });
  });

  test('another Location means another clock: 10:30 in Deira is 05:00 UTC', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    const sheet = await openNewOnTab(page);
    await sheet.getByLabel('Title').fill('Test other clock');
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await expect(sheet.getByText('Time on the clock of India Standard Time.')).toBeVisible();
    await sheet.getByLabel(/^Due/).fill('2030-03-12T10:30');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(page.getByText('Activity created')).toBeVisible();
    expectWrite(c.writes.sent[0], {
      method: 'POST',
      path: '/v1/tasks',
      body: { title: 'Test other clock', contact_id: CONTACT.id, location_id: DEIRA.id, due_at: '2030-03-12T05:00:00.000Z' },
    });
  });

  test('a time that does not exist on the Location’s clock is refused in the form (the hour clocks skip forward)', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    const sheet = await openNewOnTab(page);
    await sheet.getByLabel('Title').fill('Test gap');
    await chooseOption(page, sheet, 'Location', 'Test Location London');
    await sheet.getByLabel(/^Due/).fill('2030-03-31T01:30');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet.getByText('That time does not exist on this clock. Pick another time.')).toBeVisible();
    await expect(sheet.getByLabel(/^Due/)).toBeFocused();
    expect(c.writes.sent).toHaveLength(0);
    await sheet.getByLabel(/^Due/).fill('2030-07-15T09:00'); // summer time: UTC+1
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(page.getByText('Activity created')).toBeVisible();
    expect((c.writes.sent[0]?.body as { due_at: string }).due_at).toBe('2030-07-15T08:00:00.000Z');
  });

  test('the due time waits for the Locations: it is shown on the right clock once they arrive and is never sent as a change', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...handlers(rec), '/v1/locations': slow(1500, page1([MARINA, DEIRA, LONDON])) });
    await page.goto(PATH);
    await page.getByRole('main').getByRole('button', { name: 'Edit activity' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit activity' });
    await expect(sheet.getByLabel(/^Due/)).toBeDisabled();
    await expect(sheet.getByLabel(/^Due/)).toBeEnabled({ timeout: 10_000 });
    await expect(sheet.getByLabel(/^Due/)).toHaveValue('2030-03-11T09:00'); // 05:00 UTC on Dubai's clock, not UTC's
    await expect(sheet.getByText('Time on the clock of Gulf Standard Time.')).toBeVisible();
    await sheet.getByLabel('Title').fill('Test late clock');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { title: 'Test late clock' } });
  });

  test('a title is required and at most 200 characters: words under the field, focus there, nothing sent', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    const sheet = await openNewOnList(page);
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet.getByText('Enter a title.')).toBeVisible();
    await expect(sheet.getByLabel('Title')).toBeFocused();
    await sheet.getByLabel('Title').fill('x'.repeat(201));
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet.getByText('Use 200 characters or fewer.')).toBeVisible();
    expect(c.writes.sent).toHaveLength(0);
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const c = creating();
    const slowWrites = recordWrites(byMethod({ GET: page1([task(2)]), POST: slow(600, json({ id: NEW_ID, version: 1 }, 201)) }));
    c.handlers['/v1/tasks'] = slowWrites;
    await mockApi(page, c.handlers);
    const sheet = await openNewOnList(page);
    await sheet.getByLabel('Title').fill('Test twice');
    await sheet.getByRole('button', { name: 'Create activity' }).dblclick();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expect(slowWrites.sent).toHaveLength(1);
  });

  test('keyboard: Enter opens, the title has focus, Enter sends; Escape closes and gives focus back', async ({ page }) => {
    const c = creating();
    await mockApi(page, c.handlers);
    await page.goto('/activities');
    const open = page.getByRole('main').getByRole('button', { name: 'New activity' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'New activity' });
    await expect(sheet.getByLabel('Title')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.type('Test by keys');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expectWrite(c.writes.sent[0], { method: 'POST', path: '/v1/tasks', body: { title: 'Test by keys', location_id: null } });
  });

  const refusals: { name: string; reply: Answer; words: RegExp; field?: string; locked?: boolean }[] = [
    { name: '400 field error on the title', reply: fieldProblem(400, [{ field: 'title', code: 'too_long' }]), words: /This is too long/, field: 'Title' },
    { name: '400 field error on the due time', reply: fieldProblem(400, [{ field: 'due_at', code: 'invalid' }]), words: /This value is not valid/, field: 'Due (optional)' },
    { name: '422 task_subject_mismatch', reply: refuse(422, 'task_subject_mismatch', 'x'), words: /do not belong together/ },
    { name: '403 (for instance no tenant-wide grant)', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '404', reply: refuse(404, 'not_found', 'x'), words: /does not exist or you cannot see it/ },
    { name: '409 record_merged locks the form', reply: refuse(409, 'record_merged', 'x'), words: /merged into another one/, locked: true },
    { name: '410 locks the form', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: said in words, what was typed is kept`, async ({ page }) => {
      const c = creating([r.reply]);
      await mockApi(page, c.handlers);
      const sheet = await openNewOnTab(page);
      await sheet.getByLabel('Title').fill('Test refused');
      await sheet.getByRole('button', { name: 'Create activity' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      if (r.field) await expect(sheet.getByLabel(r.field)).toBeFocused();
      else await expect(sheet.getByRole('alert')).toBeFocused();
      await expect(sheet.getByLabel('Title')).toHaveValue('Test refused');
      expect(c.writes.sent).toHaveLength(1);
      if (r.locked) {
        await expect(sheet.getByRole('button', { name: 'Create activity' })).toHaveCount(0);
        await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
      }
    });
  }

  test('409 record_merged names where the contact went: a link to it, from the form’s message', async ({ page }) => {
    const survivor = id('contact', 2);
    const c = creating([mergedRefusal(survivor)]);
    await mockApi(page, c.handlers);
    const sheet = await openNewOnTab(page);
    await sheet.getByLabel('Title').fill('Test merged');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet.getByRole('alert')).toContainText('merged into another one');
    await expect(sheet.getByRole('link', { name: 'Open the contact it was merged into' })).toHaveAttribute('href', `/contacts/${survivor}`);
  });

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const c = creating([tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, c.handlers);
    const sheet = await openNewOnList(page);
    await sheet.getByLabel('Title').fill('Test slow');
    await sheet.getByRole('button', { name: 'Create activity' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(c.writes.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });
});

test.describe('edit', () => {
  test('a changed title: a PATCH with If-Match and the title only; the untouched due time is NOT sent again', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await expect(sheet.getByLabel(/^Due/)).toHaveValue('2030-03-11T09:00'); // 05:00 UTC on Dubai's clock
    await sheet.getByLabel('Title').fill('Test activity renamed');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Activity saved')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test activity renamed', level: 1 })).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { title: 'Test activity renamed' } });
  });

  test('a changed due time is sent as an instant on the Location’s clock', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel(/^Due/).fill('2030-03-12T18:45');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { due_at: '2030-03-12T14:45:00.000Z' } });
  });

  test('a cleared due time is sent as null', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel(/^Due/).fill('');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { due_at: null } });
  });

  test('a changed Location with an untouched due time: the same moment is shown on the new clock and only the Location is sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await expect(sheet.getByLabel(/^Due/)).toHaveValue('2030-03-11T10:30'); // 05:00 UTC in Kolkata
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { location_id: DEIRA.id } });
  });

  test('All Locations is sent as null', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'All Locations');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { location_id: null } });
  });

  test('an untitled activity can have its due time changed without inventing a title', async ({ page }) => {
    const rec = store({ title: null });
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel(/^Due/).fill('2030-03-12T09:00');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"2"', body: { due_at: '2030-03-12T05:00:00.000Z' } });
  });

  test('nothing changed: told so, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
  });

  test('412: Reload keeps the title that was typed and puts the latest due time into the untouched field; the next save has the new version and key', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Title').fill('Test mine');
    rec.state.version = 3; // someone else saved first, and moved the due time
    rec.state.due = '2030-03-13T06:00:00.000Z';
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByLabel('Title')).toHaveValue('Test mine');
    await expect(sheet.getByLabel(/^Due/)).toHaveValue('2030-03-13T10:00');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Activity saved')).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'PATCH', path: `/v1/tasks/${ONE}`, ifMatch: '"3"', body: { title: 'Test mine' } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '400 field error on the title', reply: fieldProblem(400, [{ field: 'title', code: 'too_long' }]), words: /This is too long/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '428 (mocked)', reply: refuse(428, 'precondition_required', 'x'), words: /could not be checked against the saved version/ },
  ];
  for (const r of refusals) {
    test(`${r.name} on save: said in words, the typing is kept`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      const sheet = await openEdit(page);
      await sheet.getByLabel('Title').fill('Test refused edit');
      await sheet.getByRole('button', { name: 'Save changes' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      await expect(sheet.getByLabel('Title')).toHaveValue('Test refused edit');
      if (r.locked) await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    });
  }
});

test.describe('complete, reopen', () => {
  test('Complete is shown on an open activity only; a POST with the note and expected_version, no If-Match; Reopen takes focus', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByLabel(/^Note/).fill('Test: reached the person, booked a visit');
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Activity completed')).toBeVisible();
    await expect(page.getByText('Test: reached the person, booked a visit')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/tasks/${ONE}/complete`, body: { note: 'Test: reached the person, booked a visit', expected_version: 2 } });
    await expect(page.getByRole('main').getByRole('button', { name: 'Complete activity' })).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen activity' })).toBeFocused();
  });

  test('without a note the body holds expected_version only', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(page.getByText('Activity completed')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/tasks/${ONE}/complete`, body: { expected_version: 2 } });
  });

  test('a note over 500 characters is refused in the form, nothing is sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByLabel(/^Note/).fill('x'.repeat(501));
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(sheet.getByText('Use 500 characters or fewer.')).toBeVisible();
    await expect(sheet.getByLabel(/^Note/)).toBeFocused();
    expect(rec.sent).toHaveLength(0);
  });

  test('412: Reload keeps the note; the next send carries the new version', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByLabel(/^Note/).fill('Test note kept');
    rec.state.version = 3; // someone else saved first
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    expect(rec.sent[0]?.headers['if-match']).toBeUndefined();
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByLabel(/^Note/)).toHaveValue('Test note kept');
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(page.getByText('Activity completed')).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'POST', path: `/v1/tasks/${ONE}/complete`, body: { note: 'Test note kept', expected_version: 3 } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  test('already completed by someone else: 400 invalid_transition is explained and the page is read again', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    rec.state.state = 'done';
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(sheet.getByRole('alert')).toContainText('This cannot be done in its current state');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen activity' })).toBeVisible();
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"'), POST: slow(600, json({ id: ONE, version: 3 })) }));
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByRole('button', { name: 'Complete activity' }).dblclick();
    await expect(sheet).toHaveCount(0);
    expect(rec.sent).toHaveLength(1);
  });

  for (const r of [
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410 locks the form', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/ },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '428 (mocked)', reply: refuse(428, 'precondition_required', 'x'), words: /could not be checked against the saved version/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ]) {
    test(`Complete ${r.name}: said in words, the note is kept`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      const sheet = await openComplete(page);
      await sheet.getByLabel(/^Note/).fill('Test kept note');
      await sheet.getByRole('button', { name: 'Complete activity' }).click();
      await expect(sheet.getByRole('alert')).toContainText(r.words);
      await expect(sheet.getByLabel(/^Note/)).toHaveValue('Test kept note');
    });
  }

  test('429 on complete: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, handlers(rec));
    const sheet = await openComplete(page);
    await sheet.getByRole('button', { name: 'Complete activity' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(rec.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });

  test('Reopen: shown on a done activity only; a POST with expected_version and no If-Match; the activity is open again', async ({ page }) => {
    const rec = store({ state: 'done' });
    await mockApi(page, handlers(rec));
    await page.goto(PATH);
    await expect(page.getByRole('main').getByRole('button', { name: 'Cancel activity' })).toHaveCount(0);
    await page.getByRole('main').getByRole('button', { name: 'Reopen activity' }).click();
    await expect(page.getByText('Activity reopened')).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: 'Complete activity' })).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/tasks/${ONE}/reopen`, body: { expected_version: 2 } });
  });

  test('Reopen 412: a message with Reload; after Reload the next press carries the new version', async ({ page }) => {
    const rec = store({ state: 'cancelled' });
    await mockApi(page, handlers(rec));
    await page.goto(PATH);
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen activity' })).toBeVisible(); // the record is read
    rec.state.version = 3;
    await page.getByRole('main').getByRole('button', { name: 'Reopen activity' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen activity' })).toBeFocused();
    await page.getByRole('main').getByRole('button', { name: 'Reopen activity' }).click();
    await expect(page.getByText('Activity reopened')).toBeVisible();
    expect((rec.sent[1]?.body as { expected_version: number }).expected_version).toBe(3);
  });

  for (const r of [
    { name: '400 invalid_transition (already open)', reply: fieldProblem(400, [{ field: 'state', code: 'invalid_transition' }]), words: /This cannot be done in its current state/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/ },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
  ]) {
    test(`Reopen ${r.name}: said in words under the header`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2, state: 'done' }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      await page.goto(PATH);
      await page.getByRole('main').getByRole('button', { name: 'Reopen activity' }).click();
      await expect(page.getByRole('alert')).toContainText(r.words);
    });
  }
});

test.describe('cancel (confirm dialog)', () => {
  const openCancel = async (page: Page) => {
    await page.goto(PATH);
    const opener = page.getByRole('main').getByRole('button', { name: 'Cancel activity' });
    await opener.click();
    const dialog = page.getByRole('alertdialog', { name: 'Cancel this activity?' });
    await expect(dialog).toBeVisible();
    return { opener, dialog };
  };

  test('the dialog names the action; the safe button reads Keep activity and has focus; Escape and Keep send nothing and give focus back', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { opener, dialog } = await openCancel(page);
    await expect(dialog.getByRole('button', { name: 'Keep activity' })).toBeFocused();
    await expect(dialog.locator('div.pt-4')).toHaveCount(0); // no empty message or body: no blank band above the buttons
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0); // never next to "Cancel activity"
    await expect(dialog.getByRole('button', { name: 'Cancel activity' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await page.keyboard.press('Enter'); // focus is on Keep activity
    await expect(dialog).toHaveCount(0);
    expect(rec.sent).toHaveLength(0);
  });

  test('confirming sends one POST with expected_version, no If-Match; the state is Cancelled and Reopen takes focus', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"'), POST: slow(500, json({ id: ONE, version: 3 })) }));
    await mockApi(page, handlers(rec));
    const { dialog } = await openCancel(page);
    await dialog.getByRole('button', { name: 'Cancel activity' }).dblclick();
    await expect(dialog.getByRole('button', { name: 'Cancelling…' })).toBeFocused();
    await page.keyboard.press('Escape'); // not while sending
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Activity cancelled')).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/tasks/${ONE}/cancel`, body: { expected_version: 2 } });
  });

  test('after confirming, the state reads Cancelled and Reopen takes focus', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openCancel(page);
    await dialog.getByRole('button', { name: 'Cancel activity' }).click();
    await expect(page.getByText('Activity cancelled')).toBeVisible();
    await expect(page.getByRole('main').getByText('Cancelled').first()).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen activity' })).toBeFocused();
  });

  test('412: the dialog offers Reload; after it the next confirm carries the new version', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openCancel(page);
    rec.state.version = 3;
    await dialog.getByRole('button', { name: 'Cancel activity' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Someone else saved this record first');
    await dialog.getByRole('alert').getByRole('button', { name: 'Reload' }).click();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel activity' }).click();
    await expect(page.getByText('Activity cancelled')).toBeVisible();
    expect((rec.sent[1]?.body as { expected_version: number }).expected_version).toBe(3);
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '400 invalid_transition (already cancelled)', reply: fieldProblem(400, [{ field: 'state', code: 'invalid_transition' }]), words: /This cannot be done in its current state/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410 locks the dialog', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '428 (mocked)', reply: refuse(428, 'precondition_required', 'x'), words: /could not be checked against the saved version/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: the dialog stays open and says so`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      const { dialog } = await openCancel(page);
      await dialog.getByRole('button', { name: 'Cancel activity' }).click();
      await expect(dialog.getByRole('alert')).toContainText(r.words);
      await expect(dialog.getByRole('alert')).toBeFocused();
      expect(rec.sent).toHaveLength(1);
      if (r.locked) await expect(dialog.getByRole('button', { name: 'Cancel activity' })).toHaveCount(0);
    });
  }

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, handlers(rec));
    const { dialog } = await openCancel(page);
    await dialog.getByRole('button', { name: 'Cancel activity' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(rec.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });
});

test.describe('privacy', () => {
  test('after clearClientState nothing typed remains', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [refuse(401, 'unauthenticated', 'Authentication required')]);
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Title').fill('zzmarkertitle');
    expect(page.url()).not.toContain('marker');
    expect(await page.title()).not.toContain('marker');
    expect(await storageText(page)).not.toContain('marker');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.content()).not.toContain('zzmarkertitle');
    expect(await storageText(page)).not.toContain('marker');
  });
});

test.describe('accessibility and looks', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the create sheet (empty, error, locked after an erase)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const c = creating([refuse(410, 'record_erased', 'x')]);
        await mockApi(page, c.handlers);
        await page.goto('/activities', { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').first().click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('input').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-new-empty-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-new-error-${scheme}-${dir}`);
        await sheet.locator('input').first().fill('Test axe');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-new-locked-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: the edit sheet (field error, 412 state)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const rec = store({}, [fieldProblem(400, [{ field: 'title', code: 'too_long' }])]);
        await mockApi(page, handlers(rec));
        await page.goto(PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').first().click();
        const sheet = page.getByRole('dialog');
        await sheet.getByLabel('Title').fill('Test axe edit');
        await expectNoSeriousViolations(page);
        await shot(page, `activity-edit-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-edit-error-${scheme}-${dir}`);
        rec.state.version = 5; // someone else saved first
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toContainText('Someone else saved this record first');
        await expectNoSeriousViolations(page);
        await shot(page, `activity-edit-412-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: the complete sheet and the cancel dialog (open, error)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const rec = recordWrites(byMethod({ GET: etagged(task(1, { version: 2 }), '"2"') }), [refuse(500, 'internal', 'x'), refuse(500, 'internal', 'x')]);
        await mockApi(page, handlers(rec));
        await page.goto(PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        const header = page.getByRole('main').locator('header');
        await header.getByRole('button').nth(1).click();
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('textarea')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-complete-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-complete-error-${scheme}-${dir}`);
        await sheet.locator('button[type="button"]').first().click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await header.getByRole('button').nth(2).click();
        const dialog = page.getByRole('alertdialog');
        await expect(dialog).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-cancel-dialog-${scheme}-${dir}`);
        await dialog.locator('button').last().click();
        await expect(dialog.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `activity-cancel-error-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('looks: the edit sheet and the cancel dialog on a 390 px phone', async ({ browser }) => {
    const phone = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    await mockApi(phone.page, handlers(store()));
    await phone.page.goto(PATH, { waitUntil: 'networkidle' });
    await phone.page.getByRole('main').getByRole('button', { name: 'Edit activity' }).click();
    const sheet = phone.page.getByRole('dialog', { name: 'Edit activity' });
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toBeInViewport();
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'activity-edit-phone');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await phone.page.getByRole('main').getByRole('button', { name: 'Cancel activity' }).click();
    const dialog = phone.page.getByRole('alertdialog');
    expect((await dialog.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'activity-cancel-phone');
    await phone.context.close();
  });
});

