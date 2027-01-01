// S17-26 slice 4: proof A10 (h) — a template Meta re-categorizes blocks only its own sends (PADR-048).
// Not covered yet: the staff tasks due before each affected appointment and the one admin alert (they need the
// task model; see docs/status/PROOFS.md A10).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import {
  applyMetaCategory,
  canSendTemplate,
  checkConsent,
  connectRoute,
  createWhatsAppConnection,
  getTemplate,
  recordConsent,
  registerTemplate,
} from '../../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const clock = new TestClock('2026-06-01T09:00:00Z');
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let connId: string;
let reminder: string;
let followUp: string;
const contact = '+971550000002';

const template = (tenantId: string, name: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const x = await getTemplate(tx, connId, name, 'en');
    if (!x) throw new Error('template expected');
    return x;
  });

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic A', 'AE');
  B = await makeTenant(t.db, 'Clinic B', 'IN');
  connId = await t.db.withConnector(A.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'whatsapp', 'wa-recat');
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: 'pn_recat',
      displayPhone: '+971500000009',
      wabaId: 'waba_recat',
    });
  });
  await t.db.withTenant(A.tenantId, async (tx) => {
    const base = { connection_id: connId, meta_status: 'APPROVED', language: 'en' } as const;
    reminder = await registerTemplate(
      tx,
      { ...base, template_name: 'reminder', meta_category: 'UTILITY', platform_category: 'transactional' },
      clock,
    );
    followUp = await registerTemplate(
      tx,
      { ...base, template_name: 'follow_up', meta_category: 'UTILITY', platform_category: 'transactional' },
      clock,
    );
  });
});
afterAll(async () => t?.dispose());

describe('A10 (h) Meta re-categorization', () => {
  it('before: both templates can send', async () => {
    expect(canSendTemplate(await template(A.tenantId, 'reminder')).allowed).toBe(true);
    expect(canSendTemplate(await template(A.tenantId, 'follow_up')).allowed).toBe(true);
  });

  it('Meta moves the reminder to MARKETING: that template is held, the other is not', async () => {
    const result = await t.db.withTenant(A.tenantId, (tx) =>
      applyMetaCategory(tx, reminder, 'MARKETING', clock),
    );
    expect(result).toEqual({ changed: true, becameStricter: true });
    const r = await template(A.tenantId, 'reminder');
    expect(r.effectiveCategory).toBe('marketing');
    expect(canSendTemplate(r)).toEqual({
      allowed: false,
      reason: 'template re-categorized to marketing by Meta',
    });
    expect(canSendTemplate(await template(A.tenantId, 'follow_up')).allowed).toBe(true);
  });

  it('consent is now judged on the effective (marketing) category', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordConsent(tx, {
        connection_id: connId,
        contact_wa_id: contact,
        category: 'transactional',
        granted: true,
        evidence: 'care',
      });
      const r = await getTemplate(tx, connId, 'reminder', 'en');
      expect(await checkConsent(tx, connId, contact, r?.effectiveCategory as 'marketing')).toBe(false);
    });
  });

  it('the same category again changes nothing; Meta moving it back lifts the hold', async () => {
    expect(
      await t.db.withTenant(A.tenantId, (tx) => applyMetaCategory(tx, reminder, 'MARKETING', clock)),
    ).toEqual({
      changed: false,
      becameStricter: false,
    });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => applyMetaCategory(tx, reminder, 'UTILITY', clock)),
    ).toEqual({
      changed: true,
      becameStricter: false,
    });
    expect(canSendTemplate(await template(A.tenantId, 'reminder')).allowed).toBe(true);
  });

  it('a template that is marketing by the platform is not "re-categorized" when Meta agrees', async () => {
    expect(
      canSendTemplate({
        platformCategory: 'marketing',
        effectiveCategory: 'marketing',
        metaStatus: 'APPROVED',
      }).allowed,
    ).toBe(true);
  });

  it('another tenant cannot re-categorize it, and an unknown template is an error', async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) => applyMetaCategory(tx, followUp, 'MARKETING', clock)),
    ).rejects.toThrow('template not found');
    expect((await template(A.tenantId, 'follow_up')).effectiveCategory).toBe('transactional');
  });

  it('the app can write meta_category and platform_category (the stricter category wins); never the name or the connection', async () => {
    const app = await t.raw('crm_app');
    try {
      // the name and the connection stay closed to the app
      for (const col of ['template_name', 'connection_id']) {
        await expect(app.query(`update inbound.whatsapp_template set ${col} = ${col}`)).rejects.toThrow(
          /permission denied/,
        );
      }
      await expect(
        app.query('update inbound.whatsapp_template set effective_category = effective_category'),
      ).rejects.toThrow();
    } finally {
      await app.end();
    }
    // M15-TPL-E (owner, 2027-01-01): platform_category may change at any time (staff choose the category in the CRM),
    // but the effective category stays the stricter of it and Meta's, and the waiting flag can never be set back
    // (trigger inbound.whatsapp_template_category_guard)
    const relabelled = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .updateTable('inbound.whatsapp_template')
        .set({ platform_category: 'marketing' })
        .where('template_name', '=', 'follow_up')
        .returning(['platform_category', 'effective_category'])
        .execute(),
    );
    expect(relabelled.length).toBeGreaterThan(0);
    for (const r of relabelled)
      expect(r).toEqual({ platform_category: 'marketing', effective_category: 'marketing' });
    // the other direction, the one that matters: a template Meta calls MARKETING that staff label transactional stays
    // effective marketing and is held, whoever writes the column (never sent as transactional by a relabel)
    const promo = await t.db.withTenant(A.tenantId, async (tx) => {
      const id = await registerTemplate(
        tx,
        {
          connection_id: connId,
          meta_status: 'APPROVED',
          language: 'en',
          template_name: 'promo',
          meta_category: 'MARKETING',
          platform_category: 'marketing',
        },
        clock,
      );
      return tx.db
        .updateTable('inbound.whatsapp_template')
        .set({ platform_category: 'transactional' })
        .where('id', '=', id)
        .returning(['platform_category', 'effective_category'])
        .executeTakeFirstOrThrow();
    });
    expect(promo).toEqual({ platform_category: 'transactional', effective_category: 'marketing' });
    expect(canSendTemplate(await template(A.tenantId, 'promo'))).toEqual({
      allowed: false,
      reason: 'template re-categorized to marketing by Meta',
    });
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .updateTable('inbound.whatsapp_template')
          .set({ awaiting_platform_category: true })
          .where('template_name', '=', 'follow_up')
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
