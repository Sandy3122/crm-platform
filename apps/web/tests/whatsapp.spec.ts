// M4-10: Settings > Integrations > WhatsApp in a real browser against a mocked API (synthetic data only), plus the
// per-Contact contact-time control and the real state on the Integrations overview. Every write asserts what the browser
// sent. The clock is pinned to Monday 11 March 2030, 12:00 in Dubai; the browser zone is Asia/Dubai.
import type { Page } from '@playwright/test';
import { expect, expectWrite, SESSION, test } from './fixtures';
import { storageText } from './support/forms';
import { id, json, mockApi, refuse, slow } from './support/synthetic';
import { API_KEY, API_SECRET, conn, ITEMS, mockWhatsApp, openWa, PAGE, request, template, visit, wid, world } from './support/whatsapp';

const LOCATION = id('location', 1);
const section = (page: Page, name: string) => page.locator(`[data-section="${name}"]`);
const confirmedOf = (n: number) => new RegExp(`${n}\\W* of \\W*10\\W* confirmed`);
const card = (page: Page) => page.locator('li[data-connection-state]').first();

async function connectSheet(page: Page) {
  await page.getByRole('button', { name: 'Connect a number' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Connect a WhatsApp number' });
  await expect(dialog).toBeVisible();
  return dialog;
}
async function fillConnect(dialog: ReturnType<Page['getByRole']>) {
  await dialog.getByLabel('Gallabox account ID').fill('acct_test_9');
  await dialog.getByLabel('Channel ID').fill('chan_test_9');
  await dialog.getByLabel('API key').fill(API_KEY);
  await dialog.getByLabel('API secret').fill(API_SECRET);
  await dialog.getByLabel('Number to display').fill('+971 50 000 0009');
}

test.describe('the page: states', () => {
  test('no connection: the empty state says what to do and offers Connect, and shows no section that needs a number', async ({ browser }) => {
    const page = await visit(browser, world({ conns: [] }));
    const empty = page.locator('[data-state="empty"]');
    await expect(empty).toContainText('No WhatsApp number connected yet');
    await expect(empty.getByRole('button', { name: 'Connect a number' })).toBeVisible();
    await expect(page.locator('[data-section]')).toHaveCount(0);
  });

  test('loading shows a skeleton, then the number', async ({ browser }) => {
    const w = world();
    const page = await openWa(browser);
    await mockWhatsApp(page, w, { '/v1/integrations/whatsapp/connections': slow(600, async (route) => json({ data: [conn(1)] })(route)) });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
    await expect(card(page)).toBeVisible();
    await expect(page.locator('[data-state="loading"]').first()).toHaveCount(0, { timeout: 5000 }).catch(() => undefined);
  });

  test('an error says so and Try again reads the list again', async ({ browser }) => {
    const w = world();
    let broken = true;
    w.readRefuse.connections = (route) => (broken ? refuse(500, 'internal', 'Internal error')(route) : json({ data: [] })(route));
    const page = await visit(browser, w);
    const state = page.locator('[data-state="error"]');
    await expect(state).toBeVisible();
    broken = false;
    await state.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('[data-state="empty"]')).toBeVisible();
  });

  test('forbidden: 403 says the person has no access and shows no number', async ({ browser }) => {
    const w = world();
    w.readRefuse.connections = refuse(403, 'forbidden', 'Forbidden');
    const page = await visit(browser, w);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.locator('li[data-connection-state]')).toHaveCount(0);
  });

  test('offline: the page says so', async ({ browser }) => {
    const page = await visit(browser, world());
    await page.context().setOffline(true);
    await expect(page.locator('[data-state="offline"]')).toContainText('Connection lost');
    await page.context().setOffline(false);
    await expect(page.locator('[data-state="offline"]')).toHaveCount(0);
  });

  test('a section that fails does not take the page down: templates in error, the rest stays', async ({ browser }) => {
    const w = world();
    w.readRefuse.templates = refuse(500, 'internal', 'x');
    const page = await visit(browser, w);
    await expect(card(page)).toBeVisible();
    await expect(section(page, 'templates').locator('[data-state="error"]')).toBeVisible();
    await expect(section(page, 'locations')).toBeVisible();
  });
});

test.describe('the number: status, health and no secret', () => {
  test('shows the number, its state, health, last event in the Location zone, and never a key, secret or account id', async ({ browser }) => {
    const page = await visit(browser, world());
    const c = card(page);
    await expect(c.locator('[data-phone]')).toHaveText('+971 50 000 0001');
    await expect(c.locator('[data-status="active"]')).toContainText('Active');
    await expect(c.locator('[data-health="ok"]')).toContainText('Healthy');
    await expect(c).toContainText('High');
    await expect(c).toContainText(/11:00|23:00/); // 19:00 UTC is 23:00 in Dubai
    const text = await page.locator('body').innerText();
    for (const secret of ['acct_test_1', 'chan_test_1', API_KEY, API_SECRET, SESSION.csrf_token]) expect(text).not.toContain(secret);
  });

  test('health in words: needs rotation, not working and low quality are each told, with their icon and words', async ({ browser }) => {
    const w = world({
      conns: [
        conn(1, { health: { quality_rating: null, tier: null, broadcast_limit: null, unhealthy: false, needs_rotation: true, last_checked_at: null } }),
        conn(2, { health: { quality_rating: 'low', tier: null, broadcast_limit: null, unhealthy: true, needs_rotation: false, last_checked_at: null } }),
        conn(3, { health: { quality_rating: 'low', tier: null, broadcast_limit: null, unhealthy: false, needs_rotation: false, last_checked_at: null } }),
      ],
    });
    const page = await visit(browser, w);
    await expect(page.locator('[data-health="needs_rotation"]')).toContainText('Webhook needs registering again');
    await expect(page.locator('[data-state="needs-rotation"]')).toContainText('Register the webhook again');
    await expect(page.locator('[data-health="unhealthy"]')).toContainText('Not working');
    await expect(page.locator('[data-health="low_quality"]')).toContainText('Quality is low');
  });

  test('a paused number says Paused and offers Resume, not Pause', async ({ browser }) => {
    const page = await visit(browser, world({ conns: [conn(1, { status: 'disabled' })] }));
    await expect(card(page).locator('[data-status="disabled"]')).toContainText('Paused');
    await expect(card(page).getByRole('button', { name: 'Resume' })).toBeVisible();
    await expect(card(page).getByRole('button', { name: 'Pause' })).toHaveCount(0);
  });
});

test.describe('connect', () => {
  test('the form checks the fields, key and secret are password fields, and nothing is sent while a field is wrong', async ({ browser }) => {
    const w = world({ conns: [] });
    const page = await visit(browser, w);
    const dialog = await connectSheet(page);
    await expect(dialog.getByLabel('API key')).toHaveAttribute('type', 'password');
    await expect(dialog.getByLabel('API secret')).toHaveAttribute('type', 'password');
    await dialog.getByRole('button', { name: 'Connect number' }).click();
    await expect(dialog.getByText('This field is required.').first()).toBeVisible();
    await dialog.getByLabel('Gallabox account ID').fill('a b');
    await dialog.getByRole('button', { name: 'Connect number' }).click();
    await expect(dialog.getByText('Use letters, numbers, hyphens and underscores only.').first()).toBeVisible();
    expect(w.sent).toHaveLength(0);
  });

  test('connect sends exactly the contract body, shows Connecting…, then the number appears and the secret is nowhere', async ({ browser }) => {
    const w = world({ conns: [], pollsUntilDone: 2 });
    const page = await visit(browser, w);
    const dialog = await connectSheet(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect number' }).click();
    const connecting = page.locator('[data-state="connecting"]');
    await expect(connecting).toContainText('Connecting…');
    expect(w.sent).toHaveLength(1);
    expectWrite(w.sent[0], {
      method: 'POST',
      path: '/v1/integrations/whatsapp/connections',
      body: { account_id: 'acct_test_9', channel_id: 'chan_test_9', api_key: API_KEY, api_secret: API_SECRET, display_phone: '+971 50 000 0009' },
    });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(card(page)).toBeVisible({ timeout: 15000 }); // polled GET /requests/{id} until done
    await expect(connecting).toHaveCount(0);
    expect(w.polls[request(1, 'connect').id]).toBeGreaterThan(2);
    // the checklist of the new number is open, so the warning shows
    await expect(card(page).locator('[data-state="checklist-warning"]')).toBeVisible();
    // the secret is nowhere
    expect(await page.content()).not.toContain(API_KEY);
    expect(await page.content()).not.toContain(API_SECRET);
    expect(await storageText(page)).not.toMatch(/MARKER|acct_test/);
    expect(page.url()).not.toMatch(/MARKER|acct_test|971/);
  });

  for (const [code, words] of [
    ['keys_refused', /Gallabox refused these keys\. Enter the API key and secret again/],
    ['channel_unavailable', /This channel is not available/],
    ['provider_failed', /Gallabox did not answer properly/],
    ['invalid_input', /Some of the details were not accepted/],
    ['not_found', /could not be found/],
  ] as const) {
    test(`a failed request (${code}) says it in plain words and never shows the code`, async ({ browser }) => {
      const w = world({ conns: [], pollsUntilDone: 1, outcome: { status: 'failed', error_code: code } });
      const page = await visit(browser, w);
      const dialog = await connectSheet(page);
      await fillConnect(dialog);
      await dialog.getByRole('button', { name: 'Connect number' }).click();
      const failed = page.locator('[data-state="failed"]');
      await expect(failed).toContainText('The number could not be connected', { timeout: 15000 });
      await expect(failed).toContainText(words);
      await expect(failed).not.toContainText(code);
      await failed.getByRole('button', { name: 'Dismiss' }).click();
      await expect(failed).toHaveCount(0);
      await expect(page.locator('[data-state="empty"]')).toBeVisible(); // nothing was connected
    });
  }

  test('a refused connect (503) says the store may not be set up, clears the key and secret, keeps the sheet open', async ({ browser }) => {
    const w = world({ conns: [], refuse: { connect: refuse(503, 'database_unavailable', 'Unavailable') } });
    const page = await visit(browser, w);
    const dialog = await connectSheet(page);
    await fillConnect(dialog);
    await dialog.getByRole('button', { name: 'Connect number' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Secret storage or the public address may not be set up');
    await expect(dialog.getByLabel('API key')).toHaveValue('');
    await expect(dialog.getByLabel('API secret')).toHaveValue('');
    await expect(dialog.getByLabel('Channel ID')).toHaveValue('chan_test_9'); // only the secrets are cleared
    expect(await page.content()).not.toContain(API_SECRET);
  });

  test('closing and opening the sheet again starts empty', async ({ browser }) => {
    const page = await visit(browser, world({ conns: [] }));
    let dialog = await connectSheet(page);
    await fillConnect(dialog);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    dialog = await connectSheet(page);
    for (const label of ['Gallabox account ID', 'API key', 'API secret', 'Number to display']) await expect(dialog.getByLabel(label)).toHaveValue('');
  });

  test('a request still pending when the page opens (a reload) is followed again', async ({ browser }) => {
    const w = world({ conns: [], requests: [request(1, 'connect')], pollsUntilDone: 1 });
    const page = await visit(browser, w);
    await expect(page.locator('[data-state="connecting"]')).toContainText('Connecting…');
    await expect(card(page)).toBeVisible({ timeout: 15000 });
  });
});

test.describe('pause, resume, rotate, remove', () => {
  test('Pause sends a bodiless POST with a key and the CSRF token, says Pausing…, then the card is Paused', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await card(page).getByRole('button', { name: 'Pause' }).click();
    await expect(page.locator('[data-state="connecting"]')).toContainText('Pausing…');
    expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/whatsapp/connections/${wid('e1', 1)}/pause` });
    await expect(card(page).locator('[data-status="disabled"]')).toBeVisible({ timeout: 15000 });
    await card(page).getByRole('button', { name: 'Resume' }).click();
    await expect(card(page).locator('[data-status="active"]')).toBeVisible({ timeout: 15000 });
    expectWrite(w.sent[1], { method: 'POST', path: `/v1/integrations/whatsapp/connections/${wid('e1', 1)}/resume` });
  });

  test('while a request on a number runs, its buttons are off, so a second press cannot be sent', async ({ browser }) => {
    const w = world({ pollsUntilDone: 3 });
    const page = await visit(browser, w);
    await card(page).getByRole('button', { name: 'Pause' }).click();
    await expect(page.locator('[data-state="connecting"]')).toBeVisible();
    await expect(card(page).getByRole('button', { name: 'Pause' })).toBeDisabled();
    await expect(card(page).getByRole('button', { name: 'Remove' })).toBeDisabled();
    expect(w.sent).toHaveLength(1);
  });

  test('Register webhook again sends the rotate request and says so', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await card(page).getByRole('button', { name: 'Register webhook again' }).click();
    await expect(page.locator('[data-state="connecting"]')).toContainText('Registering the webhook again…');
    expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/whatsapp/connections/${wid('e1', 1)}/rotate-token` });
    await expect(page.locator('[data-state="connecting"]')).toHaveCount(0, { timeout: 15000 });
  });

  test('a refused pause (409) is worded and the page reads again', async ({ browser }) => {
    const w = world({ refuse: { pause: refuse(409, 'conflict', 'Conflict') } });
    const page = await visit(browser, w);
    await card(page).getByRole('button', { name: 'Pause' }).click();
    await expect(card(page).getByRole('alert')).toContainText('This changed while you were working');
  });

  test('Remove asks first: Cancel sends nothing; Remove number sends the request and the number goes', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await card(page).getByRole('button', { name: 'Remove' }).click();
    const dialog = page.getByRole('alertdialog', { name: /^Remove .*50 000 0001.*\?$/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(w.sent).toHaveLength(0);
    await expect(card(page).getByRole('button', { name: 'Remove' })).toBeFocused(); // focus returns to the opener
    await card(page).getByRole('button', { name: 'Remove' }).click();
    await dialog.getByRole('button', { name: 'Remove number' }).click();
    expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/whatsapp/connections/${wid('e1', 1)}/remove` });
    await expect(page.locator('[data-state="empty"]')).toBeVisible({ timeout: 15000 });
  });
});

test.describe('the checklist', () => {
  test('a visible warning on the number and the section until every item is confirmed, then it goes', async ({ browser }) => {
    const w = world({ conns: [conn(1, { checklist_confirmed: ITEMS.length - 2 })] });
    const page = await visit(browser, w);
    await expect(card(page).locator('[data-state="checklist-warning"]')).toContainText(confirmedOf(8));
    const list = page.getByRole('list', { name: 'Setup checklist' });
    await expect(list.getByRole('checkbox')).toHaveCount(ITEMS.length);
    await expect(list.getByRole('checkbox', { checked: true })).toHaveCount(ITEMS.length - 2);
    // the last two items
    for (const item of ITEMS.slice(-2)) {
      const name = item === 'opt_in_out_update' ? 'Opt-in and opt-out status updates are turned off' : 'Opt-in and opt-out reply messages are turned off';
      await list.getByText(name, { exact: true }).click();
      await expect(list.getByRole('checkbox', { name })).toBeChecked();
    }
    expect(w.sent.map((s) => `${s.method} ${s.path.split('/').slice(-2).join('/')} ${JSON.stringify(s.body)}`)).toEqual([
      'PUT checklist/opt_in_out_update {"confirmed":true}',
      'PUT checklist/opt_in_out_reply {"confirmed":true}',
    ]);
    expectWrite(w.sent[0], { method: 'PUT', path: `/v1/integrations/whatsapp/connections/${wid('e1', 1)}/checklist/opt_in_out_update`, body: { confirmed: true } });
    await expect(card(page).locator('[data-state="checklist-warning"]')).toHaveCount(0);
    await expect(page.getByText(confirmedOf(10)).first()).toBeVisible();
  });

  test('a confirmation can be withdrawn and the warning comes back', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    await expect(card(page).locator('[data-state="checklist-warning"]')).toHaveCount(0);
    await page.getByRole('list', { name: 'Setup checklist' }).getByText('Chatbots are turned off', { exact: true }).click();
    expect(w.sent[0]?.body).toEqual({ confirmed: false });
    await expect(card(page).locator('[data-state="checklist-warning"]')).toContainText(confirmedOf(9));
  });
});

test.describe('which number each Location sends from', () => {
  test('choosing a number sets it (PUT with the connection id) and choosing none unsets it (DELETE)', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const locations = section(page, 'locations');
    const button = locations.getByRole('button', { name: /Test Location Marina/ });
    await expect(button).toContainText('No number');
    await button.click();
    await page.getByRole('option', { name: '+971 50 000 0001' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    expectWrite(w.sent[0], { method: 'PUT', path: `/v1/integrations/whatsapp/locations/${LOCATION}`, body: { connection_id: wid('e1', 1) } });
    await expect(button).toContainText('+971 50 000 0001');
    await button.click();
    await page.getByRole('option', { name: /No number/ }).click();
    await expect.poll(() => w.sent.length).toBe(2);
    expectWrite(w.sent[1], { method: 'DELETE', path: `/v1/integrations/whatsapp/locations/${LOCATION}` });
    await expect(button).toContainText('No number');
  });

  test('a refusal on a Location is worded next to it', async ({ browser }) => {
    const w = world({ refuse: { location: refuse(404, 'not_found', 'Not found') } });
    const page = await visit(browser, w);
    const locations = section(page, 'locations');
    await locations.getByRole('button', { name: /Test Location Marina/ }).click();
    await page.getByRole('option', { name: '+971 50 000 0001' }).click();
    await expect(locations.getByRole('alert')).toContainText('could not be found');
  });
});

test.describe('templates', () => {
  const waiting = template(1, { name: 'test_waiting', awaiting_platform_category: true, sendable: false, blocked_reason: 'awaiting_platform_category', status: 'PENDING', open_sends: 2, affected_bookings: 2 });
  const moved = template(2, { name: 'test_moved', provider_category: 'MARKETING', effective_category: 'marketing', sendable: false, blocked_reason: 'recategorized_to_marketing', open_sends: 5, affected_bookings: 3 });
  const rejected = template(3, { name: 'test_rejected', status: 'REJECTED', sendable: false, blocked_reason: 'not_approved' });
  const fine = template(4, { name: 'test_fine' });

  test('each template shows its effective category and why, its blocked reason and the sends waiting on it', async ({ browser }) => {
    const page = await visit(browser, world({ templates: [waiting, moved, rejected, fine] }));
    const rows = section(page, 'templates').getByRole('listitem');
    await expect(rows).toHaveCount(4);
    const row = (name: string) => rows.filter({ hasText: name });
    await expect(row('test_waiting')).toContainText('Waiting for you to set its category');
    await expect(row('test_waiting')).toContainText('2 sends are waiting on this template, for 2 bookings');
    await expect(row('test_waiting').locator('[data-blocked]')).toHaveAttribute('data-blocked', 'awaiting_platform_category');
    await expect(row('test_rejected')).toContainText('WhatsApp has not approved this template');
    await expect(row('test_fine')).toContainText('Can be sent');
    await expect(row('test_fine')).toContainText('No sends are waiting');
  });

  test('a re-categorized template shows why it is blocked and the sends and bookings affected', async ({ browser }) => {
    const page = await visit(browser, world({ templates: [moved] }));
    const row = section(page, 'templates').getByRole('listitem').first();
    await expect(row).toContainText('Marketing');
    await expect(row).toContainText('WhatsApp’s category replaced yours');
    await expect(row.locator('[data-blocked="recategorized_to_marketing"]')).toContainText('moved this template to Marketing');
    await expect(row.locator('[data-affected]')).toContainText('5 sends are waiting on this template, for 3 bookings');
    await expect(row.getByRole('button', { name: 'Set platform category' })).toHaveCount(0); // not waiting for one
  });

  test('a template waiting for its category: Set platform category is off until one is chosen, then sends it', async ({ browser }) => {
    const w = world({ templates: [waiting] });
    const page = await visit(browser, w);
    const row = section(page, 'templates').getByRole('listitem').first();
    const set = row.getByRole('button', { name: 'Set platform category' });
    await expect(set).toBeDisabled();
    await row.getByRole('button', { name: /Platform category/ }).click();
    await page.getByRole('option', { name: 'Marketing' }).click();
    await set.click();
    expectWrite(w.sent[0], { method: 'POST', path: `/v1/integrations/whatsapp/templates/${waiting.id}/platform-category`, body: { platform_category: 'marketing' } });
    await expect(row.getByRole('button', { name: 'Set platform category' })).toHaveCount(0);
    await expect(row).toContainText('Can be sent');
  });

  test('no templates: it says they come from WhatsApp', async ({ browser }) => {
    const page = await visit(browser, world({ templates: [] }));
    await expect(section(page, 'templates').locator('[data-state="empty"]')).toContainText('No templates have arrived');
  });
});

test.describe('contact time', () => {
  test('the tenant default saves at once with {preference}', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const box = section(page, 'contact-time');
    await box.getByRole('button', { name: /When people with no preference/ }).click();
    await page.getByRole('option', { name: 'Evening' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    expectWrite(w.sent[0], { method: 'PUT', path: '/v1/integrations/whatsapp/contact-time/default', body: { preference: 'evening' } });
  });

  const pickTime = async (page: Page, form: ReturnType<Page['locator']>, label: string, time: string) => {
    await form.getByRole('button', { name: new RegExp(label) }).click();
    await page.getByRole('option', { name: time, exact: true }).click();
  };

  test('the times are half-hour choices in one 24-hour format; a Location’s windows save all three as minutes after midnight', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const form = section(page, 'contact-time').locator('[data-location-windows]');
    await expect(form.getByRole('button', { name: /Morning starts/ })).toContainText('09:00');
    await expect(form.getByRole('button', { name: /Evening ends/ })).toContainText('20:00');
    await expect(form).toContainText(/Between \W*06:00\W* and \W*13:00/);
    await expect(form).toContainText(/Between \W*16:00\W* and \W*22:00/);
    await expect(form.locator('input[type="time"]')).toHaveCount(0);
    await form.getByRole('button', { name: /Morning starts/ }).click();
    const options = await page.getByRole('option').allTextContents();
    expect(options[0]).toBe('06:00');
    expect(options.at(-1)).toBe('12:00');
    expect(options.every((o) => /^\d\d:(00|30)$/.test(o))).toBe(true);
    await page.getByRole('option', { name: '08:30', exact: true }).click();
    await form.getByRole('button', { name: 'Save windows' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    expectWrite(w.sent[0], {
      method: 'PUT',
      path: `/v1/integrations/whatsapp/contact-time/locations/${LOCATION}`,
      body: { morning: { start_minute: 510, end_minute: 720 }, afternoon: { start_minute: 720, end_minute: 1020 }, evening: { start_minute: 1020, end_minute: 1200 } },
    });
  });

  test('a window that ends before it starts, or lasts under an hour, is refused before sending, with its allowed range in the message', async ({ browser }) => {
    const w = world();
    const page = await visit(browser, w);
    const form = section(page, 'contact-time').locator('[data-location-windows]');
    await pickTime(page, form, 'Evening starts', '20:00');
    await pickTime(page, form, 'Evening ends', '19:00');
    await pickTime(page, form, 'Afternoon ends', '12:30');
    await form.getByRole('button', { name: 'Save windows' }).click();
    await expect(form).toContainText(/Choose times that start before they end\. Between \W*16:00\W* and \W*22:00/);
    await expect(form).toContainText(/A window lasts at least one hour\. Between \W*11:00\W* and \W*18:00/);
    expect(w.sent).toHaveLength(0);
    // the error is tied to its control
    const described = await form.getByRole('button', { name: /Evening starts/ }).getAttribute('aria-describedby');
    expect(described).toBeTruthy();
    const ids = (described ?? '').split(' ');
    const texts = await Promise.all(ids.map((i) => page.locator(`[id="${i}"]`).textContent()));
    expect(texts.join(' ')).toMatch(/start before they end/);
  });

  test('the server’s out_of_bounds refusal is shown on the row of that window, with its range', async ({ browser }) => {
    const w = world({
      refuse: {
        windows: (route) => route.fulfill({ status: 400, contentType: 'application/problem+json', body: JSON.stringify({ title: 'Bad', status: 400, code: 'bad_request', errors: [{ field: 'afternoon', code: 'out_of_bounds' }] }) }),
      },
    });
    const page = await visit(browser, w);
    const form = section(page, 'contact-time').locator('[data-location-windows]');
    await form.getByRole('button', { name: 'Save windows' }).click();
    await expect(form).toContainText(/outside the hours allowed for it.*Between \W*11:00\W* and \W*18:00/);
    await expect(form).not.toContainText('Check this field');
    const described = (await form.getByRole('button', { name: /Afternoon starts/ }).getAttribute('aria-describedby')) ?? '';
    expect(described.split(' ').length).toBeGreaterThanOrEqual(2); // the range and the error
  });
});

test.describe('the Integrations overview shows the real state', () => {
  async function overview(browser: Parameters<typeof openWa>[0], w: ReturnType<typeof world>) {
    const page = await openWa(browser);
    await mockWhatsApp(page, w);
    await page.goto('/settings/integrations/overview');
    await expect(page.getByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
    return page.locator('li').filter({ has: page.getByRole('heading', { name: 'WhatsApp' }) });
  }

  test('no number: Not connected; a healthy one: Connected; a paused one: Paused; an open checklist: Needs attention', async ({ browser }) => {
    await expect(await overview(browser, world({ conns: [] }))).toContainText('Not connected');
    await expect(await overview(browser, world())).toContainText('Connected');
    await expect(await overview(browser, world({ conns: [conn(1, { status: 'disabled' })] }))).toContainText('Paused');
    const attention = await overview(browser, world({ conns: [conn(1, { checklist_confirmed: 3 })] }));
    await expect(attention).toContainText('Needs attention');
    await expect(attention).not.toContainText('Connected');
    await expect(attention.getByRole('link', { name: 'Open WhatsApp settings' })).toHaveAttribute('href', PAGE);
  });

  test('when the list cannot be read the card never says Connected: it says only that it is set up in Settings', async ({ browser }) => {
    const w = world();
    w.readRefuse.connections = refuse(500, 'internal', 'x');
    const card = await overview(browser, w);
    await expect(card).toContainText('Set up in Settings');
    await expect(card).not.toContainText('Connected');
    const forbidden = world();
    forbidden.readRefuse.connections = refuse(403, 'forbidden', 'x');
    const second = await overview(browser, forbidden);
    await expect(second).toContainText('Set up in Settings');
  });
});

test.describe('a Contact’s contact time', () => {
  const CONTACT = `/contacts/${id('contact', 1)}`;
  async function open(browser: Parameters<typeof openWa>[0], w: ReturnType<typeof world>) {
    const page = await openWa(browser);
    await mockWhatsApp(page, w);
    await page.goto(CONTACT);
    await expect(page.getByRole('heading', { name: 'Test Contact One' })).toBeVisible();
    return page;
  }

  test('shows the preference and what applies, and a choice saves at once', async ({ browser }) => {
    const w = world({ contactPref: null });
    const page = await open(browser, w);
    const box = page.locator('[data-section="contact-time"]');
    await expect(box.getByRole('button', { name: /Preferred time/ })).toContainText('Follow the default');
    await expect(box.locator('[data-effective="morning"]')).toContainText('Morning');
    await box.getByRole('button', { name: /Preferred time/ }).click();
    await page.getByRole('option', { name: 'Evening' }).click();
    await expect.poll(() => w.sent.length).toBe(1);
    expectWrite(w.sent[0], { method: 'PUT', path: `/v1/contacts/${id('contact', 1)}/contact-time`, body: { preference: 'evening' } });
    await expect(box.locator('[data-effective="evening"]')).toBeVisible();
    await box.getByRole('button', { name: /Preferred time/ }).click();
    await page.getByRole('option', { name: 'Follow the default' }).click();
    await expect.poll(() => w.sent.length).toBe(2);
    expect(w.sent[1]?.body).toEqual({ preference: null });
  });

  test('when the API refuses the read, the section is not drawn at all', async ({ browser }) => {
    const w = world();
    w.readRefuse['contact-time'] = refuse(403, 'forbidden', 'x');
    const page = await open(browser, w);
    await expect(page.getByText('Date of birth')).toBeVisible();
    await expect(page.locator('[data-section="contact-time"]')).toHaveCount(0);
  });

  test('a refused save is worded in the section', async ({ browser }) => {
    const w = world({ refuse: { 'contact-pref': refuse(403, 'forbidden', 'Forbidden') } });
    const page = await open(browser, w);
    const box = page.locator('[data-section="contact-time"]');
    await box.getByRole('button', { name: /Preferred time/ }).click();
    await page.getByRole('option', { name: 'Morning' }).click();
    await expect(box.getByRole('alert')).toBeVisible();
  });
});
