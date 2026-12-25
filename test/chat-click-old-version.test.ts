// M16-06a: the PREVIOUS program version runs against the new schema for a while (a rolling release: expand/contract, PADR-025).
// Its statements are written here as main (schema 89) wrote them, as the application role: the insert of a thread's identifier row
// with a click id and without a click time, the insert of a Lead's identifier row (no WhatsApp click time, no ad id), and its
// 90-day deletion, which empties every click id and the click time together. Each must still be accepted by the new schema.
// A refusal here is a fault in the migration, not in this test. Real PostgreSQL 18. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let registry: ReturnType<typeof composeRuntime>['registry'];

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Old version A', 'AE');
  registry = composeRuntime(t.db, clock).registry;
}, 90_000);
afterAll(async () => t?.dispose());

const app = <R = Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  t.db.withTenant(A.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as unknown as ContactCtx as InquiryCtx;

describe('statements of the previous version on the new schema', () => {
  it("a thread's identifier row: the insert with a click id and no click time, as createConversation of schema 89 wrote it", async () => {
    const id = uuidv7();
    const now = clock.now();
    await app(sql`insert into conversation.conversation (id, channel, contact_id, identity_state, location_id, first_touch, flagged_for_staff, status, version, created_at, updated_at)
      values (${id}, 'whatsapp', null, 'held_for_staff', ${A.locationIds[0]}, '{}', false, 'open', 1, ${now}, ${now})`);
    await app(sql`insert into conversation.conversation_identifier (conversation_id, ctwa_clid, meta_lead_id, wa_source_url, wa_headline, raw_source_value)
      values (${id}, 'CtwaOldVersion', null, 'https://ads.example.com/old', 'Old headline', null)`);
    const row = (
      await app<{ ctwa_clid: string; clicked_at: Date | null }>(
        sql`select ctwa_clid, clicked_at from conversation.conversation_identifier where conversation_id = ${id}`,
      )
    )[0];
    expect(row).toEqual({ ctwa_clid: 'CtwaOldVersion', clicked_at: null });
    // and one without any click id
    const other = uuidv7();
    await app(sql`insert into conversation.conversation (id, channel, contact_id, identity_state, location_id, first_touch, flagged_for_staff, status, version, created_at, updated_at)
      values (${other}, 'whatsapp', null, 'held_for_staff', ${A.locationIds[0]}, '{}', false, 'open', 1, ${now}, ${now})`);
    await app(sql`insert into conversation.conversation_identifier (conversation_id, ctwa_clid, meta_lead_id, wa_source_url, wa_headline, raw_source_value)
      values (${other}, null, 'lead-old-version', null, null, null)`);
  });

  it("a Lead's identifier row: the insert as writeIdentifiers of schema 89 wrote it, and the 90-day deletion that empties every click id with the click time", async () => {
    const lead = await t.db.withTenant(A.tenantId, async (tx) => {
      const p = await createContact(ctx(tx) as ContactCtx, {
        name: 'Old Version Lead',
        locationId: A.locationIds[0] as string,
      });
      return (
        await createInquiry(ctx(tx), { contactId: p.id, locationId: A.locationIds[0] as string } as never)
      ).id;
    });
    const at = new Date(clock.now().getTime() - 100 * 86_400_000);
    // the row the new code wrote is replaced by the one the old code would have written
    await app(sql`delete from inquiry.first_touch_identifier where inquiry_id = ${lead}`);
    await app(sql`insert into inquiry.first_touch_identifier
        (inquiry_id, ctwa_clid, meta_lead_id, wa_source_url, wa_headline, raw_source_value, gclid, gbraid, wbraid, fbclid, fbc, fbp, clicked_at, result_seed)
      values (${lead}, 'CtwaOld', 'lead-old-1', 'https://ads.example.com/old', 'Old headline', null, 'GclidOld', null, null, 'FbclidOld', 'fb.1.1.Old', 'fb.1.2.9', ${at}, ${randomBytes(32).toString('hex')})`);
    // the deletion of schema 89
    const gone = await app(sql`update inquiry.first_touch_identifier t
         set ctwa_clid = null, gclid = null, gbraid = null, wbraid = null, fbclid = null, fbc = null, fbp = null, clicked_at = null
       where t.inquiry_id = ${lead} returning 1`);
    expect(gone).toHaveLength(1);
    expect(
      (
        await app(
          sql`select ctwa_clid, gclid, clicked_at, meta_lead_id from inquiry.first_touch_identifier where inquiry_id = ${lead}`,
        )
      )[0],
    ).toEqual({ ctwa_clid: null, gclid: null, clicked_at: null, meta_lead_id: 'lead-old-1' });
  });

  it('the old deletion on a Lead that already has a WhatsApp click time and ad ids (written by the new version) is accepted too', async () => {
    const lead = await t.db.withTenant(A.tenantId, async (tx) => {
      const p = await createContact(ctx(tx) as ContactCtx, {
        name: 'Mixed Version Lead',
        locationId: A.locationIds[0] as string,
      });
      return (
        await createInquiry(ctx(tx), { contactId: p.id, locationId: A.locationIds[0] as string } as never)
      ).id;
    });
    const at = new Date(clock.now().getTime() - 100 * 86_400_000);
    await app(
      sql`update inquiry.first_touch_identifier set ctwa_clid = 'CtwaMixed', wa_clicked_at = ${at}, wa_ad_id = 'ad_mixed', wa_ad_type = 'image' where inquiry_id = ${lead}`,
    );
    const gone = await app(sql`update inquiry.first_touch_identifier t
         set ctwa_clid = null, gclid = null, gbraid = null, wbraid = null, fbclid = null, fbc = null, fbp = null, clicked_at = null
       where t.inquiry_id = ${lead} returning 1`);
    expect(gone).toHaveLength(1);
  });
});
