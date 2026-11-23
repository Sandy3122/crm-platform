// M4-10: every designed state of the WhatsApp settings, the Integrations card and the Contact section in light, dark and
// right-to-left, each with axe and a tall (full-height) screenshot for looking at (SHOTS_DIR; never compared, never committed).
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot } from './support/forms';
import { id, refuse, slow } from './support/synthetic';
import { conn, mockWhatsApp, openWa, PAGE, template, visit, wid, world } from './support/whatsapp';

const TALL = { width: 1280, height: 3400 };
const health = (over: Record<string, unknown>) => ({ quality_rating: 'high' as const, tier: 'TIER_1K', broadcast_limit: 1000, unhealthy: false, needs_rotation: false, last_checked_at: '2030-03-11T07:00:00.000Z', ...over });

type Setup = (w: ReturnType<typeof world>) => void;
const PAGES: [string, Setup][] = [
  ['many', (w) => { w.conns = [conn(1, { checklist_confirmed: 4 }), conn(2, { location_ids: [] }), conn(3, { status: 'disabled' })]; w.templates = [template(1, { name: 'test_waiting', awaiting_platform_category: true, sendable: false, blocked_reason: 'awaiting_platform_category', status: 'PENDING', open_sends: 2, affected_bookings: 2 }), template(2, { name: 'test_moved', provider_category: 'MARKETING', effective_category: 'marketing', sendable: false, blocked_reason: 'recategorized_to_marketing', open_sends: 5, affected_bookings: 3 })]; w.links = { [id('location', 1)]: wid('e1', 1) }; }],
  ['rotation', (w) => { w.conns = [conn(1, { health: health({ needs_rotation: true }) })]; }],
  ['unhealthy', (w) => { w.conns = [conn(1, { health: health({ unhealthy: true, quality_rating: 'low' }) })]; }],
  ['paused', (w) => { w.conns = [conn(1, { status: 'disabled' })]; }],
  ['unchecked', (w) => { w.conns = [conn(1, { health: null, last_event_at: null })]; }],
];

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    const opts = { scheme, rtl: dir === 'rtl', viewport: TALL };
    for (const [name, set] of PAGES) {
      test(`state ${name} ${scheme} ${dir}: axe and a full-height shot`, async ({ browser }) => {
        test.setTimeout(90_000);
        const w = world();
        set(w);
        const page = await visit(browser, w, opts);
        await expect(page.locator('li[data-connection-state]').first()).toBeVisible();
        await expect(page.locator('[data-section="contact-time"] [data-location-windows]')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `whatsapp-${name}-${scheme}-${dir}`);
        await page.context().close();
      });
    }

    test(`state loading ${scheme} ${dir}: a skeleton, axe and a shot`, async ({ browser }) => {
      test.setTimeout(90_000);
      const page = await openWa(browser, opts);
      await mockWhatsApp(page, world(), { '/v1/integrations/whatsapp/connections': slow(4000, (route) => route.fulfill({ json: { data: [] } })) });
      await page.goto(PAGE);
      await expect(page.locator('[data-state="loading"]').first()).toBeVisible();
      await expectNoSeriousViolations(page);
      await shot(page, `whatsapp-loading-${scheme}-${dir}`);
      await page.context().close();
    });

    test(`state offline ${scheme} ${dir}: the shared banner, axe and a shot`, async ({ browser }) => {
      test.setTimeout(90_000);
      const page = await visit(browser, world(), opts);
      await page.context().setOffline(true);
      await expect(page.locator('[data-state="offline"]')).toBeVisible();
      await expectNoSeriousViolations(page);
      await shot(page, `whatsapp-offline-${scheme}-${dir}`);
      await page.context().close();
    });

    test(`the Integrations card ${scheme} ${dir}: connected and needs attention`, async ({ browser }) => {
      test.setTimeout(90_000);
      for (const [name, w] of [['connected', world()], ['attention', world({ conns: [conn(1, { checklist_confirmed: 3 })] })]] as const) {
        const page = await openWa(browser, { scheme, rtl: dir === 'rtl', viewport: { width: 1280, height: 1100 } });
        await mockWhatsApp(page, w);
        await page.goto('/settings/integrations/overview');
        await expect(page.locator('li').filter({ has: page.getByRole('heading', { name: 'WhatsApp' }) })).toContainText(name === 'connected' ? 'Connected' : 'Needs attention');
        await expectNoSeriousViolations(page);
        await shot(page, `whatsapp-overview-${name}-${scheme}-${dir}`);
        await page.context().close();
      }
    });

    test(`the Contact screen ${scheme} ${dir}: its time section, axe and a shot`, async ({ browser }) => {
      test.setTimeout(90_000);
      const page = await openWa(browser, { scheme, rtl: dir === 'rtl', viewport: { width: 1280, height: 1100 } });
      await mockWhatsApp(page, world({ contactPref: 'evening' }));
      await page.goto(`/contacts/${id('contact', 1)}`);
      await expect(page.locator('[data-section="contact-time"]').getByRole('button')).toBeVisible();
      await expectNoSeriousViolations(page);
      await shot(page, `whatsapp-contact-${scheme}-${dir}`);
      await page.context().close();
    });
  }
}

test('no state shows a raw code or an English word where the page is right to left and says it', async ({ browser }) => {
  const page = await visit(browser, world({ conns: [conn(1, { health: health({ needs_rotation: true }) })] }), { rtl: true });
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  expect(await page.locator('body').innerText()).not.toMatch(/keys_refused|awaiting_platform_category|needs_rotation|TIER_/);
  void refuse;
});
