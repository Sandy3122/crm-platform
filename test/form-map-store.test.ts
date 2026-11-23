// M5-05 (PADR-037): the form field map and the unmapped answers on real PostgreSQL, with their A1 isolation cases.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  deleteUnmappedOfContacts,
  FormMapError,
  listUnmapped,
  loadFormMap,
  moveUnmappedToSurvivor,
  parseTarget,
  recordUnmapped,
  removeFieldMapping,
  setFieldMapping,
} from '../src/platform/inbound/form-map-store.ts';
import { applyFormMap } from '../src/platform/inbound/form-mapping.ts';
import { connectRoute, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const clock = new TestClock('2026-11-23T09:00:00Z');
const LOC = '0190a000-0000-7000-8000-000000000001';
const CONTACT_1 = '0190a000-0000-7000-8000-0000000000c1';
let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let routeA = '';
let routeB = '';
let hostedA = '';

const lead = async (tenant: typeof A, routeId: string, id: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: id,
      eventType: 'leadgen',
      payload: { leadgen_id: id },
    });
    return e.id;
  });

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Clinic Map A', 'AE');
  B = await makeTenant(t.db, 'Clinic Map B', 'IN');
  routeA = await t.db.withConnector(A.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1310001'));
  routeB = await t.db.withConnector(B.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', '1310002'));
  hostedA = await t.db.withTenant(A.tenantId, async (tx) => {
    const r = await tx.db
      .insertInto('inbound.hosted_form')
      .values({ form_key: 'clinic-site', allowed_origins: ['https://clinic.example.com'] } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
});
afterAll(async () => t?.dispose());

describe('the form field map', () => {
  it('a stored map is loaded for applyFormMap, keyed by field key, on null-prototype objects', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      const src = { routeId: routeA };
      await setFieldMapping(
        tx,
        src,
        '2310001',
        'which_clinic',
        { kind: 'location', values: { Jumeirah: LOC } },
        clock.now(),
      );
      await setFieldMapping(tx, src, '2310001', 'mobile', { kind: 'contact', field: 'phone' }, clock.now());
      await setFieldMapping(
        tx,
        src,
        '2310001',
        'treatment',
        { kind: 'inquiry_field', fieldKey: 'treatment', options: { Implants: 'implants' } },
        clock.now(),
      );
      await setFieldMapping(
        tx,
        src,
        '2310001',
        '__proto__',
        { kind: 'inquiry_field', fieldKey: 'notes' },
        clock.now(),
      );
      await setFieldMapping(
        tx,
        src,
        '2310001',
        'optin',
        { kind: 'consent', channel: 'whatsapp', purpose: 'marketing' },
        clock.now(),
      );
      const map = await loadFormMap(tx, src, '2310001', null);
      expect(Object.getPrototypeOf(map.fields)).toBeNull();
      const r = applyFormMap(
        [
          { key: 'mobile', values: ['+971500000001'] },
          { key: 'which_clinic', values: ['jumeirah'] },
          { key: 'treatment', values: ['Implants'] },
          { key: '__proto__', values: ['call after 5'] },
        ],
        [{ key: 'optin', checked: true }],
        map,
      );
      expect(r.contact.phone).toBe('+971500000001');
      expect(r.locationId).toBe(LOC);
      expect(r.inquiryFields).toEqual([
        { fieldKey: 'treatment', value: 'implants' },
        { fieldKey: 'notes', value: 'call after 5' },
      ]);
      expect(r.consents).toHaveLength(1);
      // another form of the same Page has its own (empty) map
      expect(Object.keys((await loadFormMap(tx, src, '2310002', null)).fields)).toEqual([]);
    });
  });

  it('changing a mapping replaces it; removing it leaves the field unmapped', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      const src = { routeId: routeA };
      await setFieldMapping(tx, src, '2310003', 'q1', { kind: 'inquiry_field', fieldKey: 'a' }, clock.now());
      await setFieldMapping(tx, src, '2310003', 'q1', { kind: 'ignore' }, clock.now());
      expect((await loadFormMap(tx, src, '2310003', null)).fields.q1).toEqual({ kind: 'ignore' });
      expect(await removeFieldMapping(tx, src, '2310003', 'q1')).toBe(true);
      expect(await removeFieldMapping(tx, src, '2310003', 'q1')).toBe(false);
      expect((await loadFormMap(tx, src, '2310003', null)).fields.q1).toBeUndefined();
    });
  });

  it('a target that does not fit its kind is refused on write, and ignored if one is found stored', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      const src = { routeId: routeA };
      await expect(
        setFieldMapping(
          tx,
          src,
          '2310004',
          'q',
          { kind: 'contact', field: 'shoe_size' as never },
          clock.now(),
        ),
      ).rejects.toBeInstanceOf(FormMapError);
      await expect(
        setFieldMapping(
          tx,
          src,
          '2310004',
          'q',
          { kind: 'location', values: { A: 'not-a-uuid' } },
          clock.now(),
        ),
      ).rejects.toBeInstanceOf(FormMapError);
      await expect(
        setFieldMapping(tx, src, 'bad form id!', 'q', { kind: 'ignore' }, clock.now()),
      ).rejects.toMatchObject({ code: 'invalid_key' });
      // a row written past the store (a bad deploy, a manual edit) is never trusted
      await tx.db
        .insertInto('inbound.form_field_map')
        .values({
          route_id: routeA,
          hosted_form_id: null,
          form_id: '2310004',
          field_key: 'raw',
          kind: 'contact',
          target: '{"field":"x"}',
        })
        .execute();
      expect((await loadFormMap(tx, src, '2310004', null)).fields.raw).toBeUndefined();
    });
    expect(parseTarget('consent', { channel: 'whatsapp', purpose: 'sales' })).toBeUndefined();
  });

  it('a hosted form has its own map, separate from the Page with the same form id', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await setFieldMapping(tx, { hostedFormId: hostedA }, 'hosted', 'q', { kind: 'ignore' }, clock.now());
      expect(Object.keys((await loadFormMap(tx, { hostedFormId: hostedA }, 'hosted', null)).fields)).toEqual([
        'q',
      ]);
      expect(Object.keys((await loadFormMap(tx, { routeId: routeA }, 'hosted', null)).fields)).toEqual([]);
    });
  });

  it('a row names exactly one source (the database refuses none or both)', async () => {
    for (const cols of [
      { route_id: null, hosted_form_id: null },
      { route_id: routeA, hosted_form_id: hostedA },
    ])
      await expect(
        t.db.withTenant(A.tenantId, (tx) =>
          tx.db
            .insertInto('inbound.form_field_map')
            .values({ ...cols, form_id: 'f', field_key: 'k', kind: 'ignore', target: '{}' })
            .execute(),
        ),
      ).rejects.toThrow(/check/);
  });
});

describe('unmapped answers', () => {
  it('recorded once per lead, field and reason; listed with counts, samples only for choice answers', async () => {
    const src = { routeId: routeA };
    const lead1 = await lead(A, routeA, '9310001');
    const lead2 = await lead(A, routeA, '9310002');
    await t.db.withTenant(A.tenantId, async (tx) => {
      const u = [
        { fieldKey: 'treatment', values: ['Braces'], reason: 'unknown_option' as const },
        { fieldKey: 'story', values: ['a long free text about my teeth'], reason: 'no_mapping' as const },
      ];
      expect(
        await recordUnmapped(tx, {
          source: src,
          formId: '2310009',
          inboxId: lead1,
          contactId: CONTACT_1,
          unmapped: u,
        }),
      ).toBe(2);
      // a retried processing run adds nothing
      expect(
        await recordUnmapped(tx, {
          source: src,
          formId: '2310009',
          inboxId: lead1,
          contactId: CONTACT_1,
          unmapped: u,
        }),
      ).toBe(0);
      await recordUnmapped(tx, {
        source: src,
        formId: '2310009',
        inboxId: lead2,
        contactId: CONTACT_1,
        unmapped: [{ fieldKey: 'treatment', values: ['Veneers'], reason: 'unknown_option' }],
      });
      const list = await listUnmapped(tx, src);
      const byField = Object.fromEntries(list.map((l) => [l.fieldKey, l]));
      expect(byField.treatment).toMatchObject({ count: 2, reason: 'unknown_option' });
      expect([...(byField.treatment?.samples ?? [])].sort()).toEqual(['Braces', 'Veneers']);
      // free text is counted, never shown
      expect(byField.story).toMatchObject({ count: 1, samples: [] });
    });
  });

  it("erasure deletes an erased Contact's rows; a merge moves them to the survivor", async () => {
    const src = { routeId: routeA };
    const inbox = await lead(A, routeA, '9310003');
    const loser = uuidv7();
    const survivor = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordUnmapped(tx, {
        source: src,
        formId: '2310010',
        inboxId: inbox,
        contactId: loser,
        unmapped: [{ fieldKey: 'q', values: ['x'], reason: 'no_mapping' }],
      });
      expect(await moveUnmappedToSurvivor(tx, loser, survivor)).toBe(1);
      expect(await deleteUnmappedOfContacts(tx, [loser])).toBe(0);
      expect(await deleteUnmappedOfContacts(tx, [survivor])).toBe(1);
    });
  });
});

describe('A1: the two tables never cross tenants', () => {
  it("tenant B reads none of A's rows, and cannot update or delete them", async () => {
    const inbox = await lead(A, routeA, '9310020');
    await t.db.withTenant(A.tenantId, async (tx) => {
      await setFieldMapping(tx, { routeId: routeA }, '2310020', 'q', { kind: 'ignore' }, clock.now());
      await recordUnmapped(tx, {
        source: { routeId: routeA },
        formId: '2310020',
        inboxId: inbox,
        contactId: null,
        unmapped: [{ fieldKey: 'q', values: ['secret answer'], reason: 'no_mapping' }],
      });
    });
    await t.db.withTenant(B.tenantId, async (tx) => {
      for (const table of ['inbound.form_field_map', 'inbound.unmapped_answer'] as const) {
        const rows = await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(
          tx.db,
        );
        expect(rows.rows[0]?.n).toBe(0);
      }
      const upd = await tx.db
        .updateTable('inbound.form_field_map')
        .set({ kind: 'contact' })
        .executeTakeFirst();
      expect(upd.numUpdatedRows).toBe(0n);
      const del = await tx.db.deleteFrom('inbound.unmapped_answer').executeTakeFirst();
      expect(del.numDeletedRows).toBe(0n);
      // B's own map works and B's load of A's source finds nothing
      expect(Object.keys((await loadFormMap(tx, { routeId: routeA }, '2310020', null)).fields)).toEqual([]);
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      expect((await listUnmapped(tx, { routeId: routeA })).some((l) => l.formId === '2310020')).toBe(true);
    });
  });

  it("tenant B cannot point a row at A's route, hosted form or inbox entry (two-column foreign keys)", async () => {
    const inboxA = await lead(A, routeA, '9310021');
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        setFieldMapping(tx, { routeId: routeA }, '2310021', 'q', { kind: 'ignore' }, clock.now()),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        setFieldMapping(tx, { hostedFormId: hostedA }, 'hosted', 'q', { kind: 'ignore' }, clock.now()),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        recordUnmapped(tx, {
          source: { routeId: routeB },
          formId: '2310021',
          inboxId: inboxA,
          contactId: null,
          unmapped: [{ fieldKey: 'q', values: ['x'], reason: 'no_mapping' }],
        }),
      ),
    ).rejects.toThrow(/invalid_key|foreign key/); // B cannot even see A's inbox entry
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{
        n: number;
      }>`select (select count(*) from inbound.form_field_map) + (select count(*) from inbound.unmapped_answer) as n`.execute(
        tx.db,
      ),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });

  it('crm_app may change only kind, target and updated_at of a map row, and only contact_id of an unmapped row', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await expect(
        sql`update inbound.form_field_map set field_key = 'other' where route_id = ${routeA}`.execute(tx.db),
      ).rejects.toThrow(/permission denied/);
    });
    await t.db.withTenant(A.tenantId, async (tx) => {
      await expect(sql`update inbound.unmapped_answer set raw_values = '{}'`.execute(tx.db)).rejects.toThrow(
        /permission denied/,
      );
    });
  });
});

describe('the composition root wires erasure and merge', () => {
  it('the registered erasure hook and merge mover act on the unmapped answers', async () => {
    const { unmappedAnswerErasureHook, unmappedAnswerMergeMover } = await import('../src/app/compose.ts');
    const inbox = await lead(A, routeA, '9310030');
    const loser = uuidv7();
    const survivor = uuidv7();
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordUnmapped(tx, {
        source: { routeId: routeA },
        formId: '2310030',
        inboxId: inbox,
        contactId: loser,
        unmapped: [{ fieldKey: 'q', values: ['x'], reason: 'no_mapping' }],
      });
      const c = { tx, clock } as never;
      expect(await unmappedAnswerMergeMover(c, { loserId: loser, survivorId: survivor } as never)).toEqual({
        unmapped_form_answers: 1,
      });
      expect(await unmappedAnswerErasureHook(c, { erasedIds: [survivor] })).toEqual({
        unmapped_form_answers: 1,
      });
    });
  });
});

describe('isolation review fixes', () => {
  it('without a Contact only the field and the reason are kept, never the answers (the database refuses them too)', async () => {
    const inbox = await lead(A, routeA, '9310040');
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordUnmapped(tx, {
        source: { routeId: routeA },
        formId: '2310040',
        inboxId: inbox,
        contactId: null,
        unmapped: [{ fieldKey: 'story', values: ['private words'], reason: 'no_mapping' }],
      });
      const rows = await tx.db
        .selectFrom('inbound.unmapped_answer')
        .select(['raw_values'])
        .where('inbox_id', '=', inbox)
        .execute();
      expect(rows).toEqual([{ raw_values: [] }]);
    });
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        sql`insert into inbound.unmapped_answer (route_id, form_id, field_key, reason, raw_values, inbox_id)
            values (${routeA}, '2310040', 'x', 'no_mapping', array['private'], ${inbox})`.execute(tx.db),
      ),
    ).rejects.toThrow(/unmapped_answer_values_need_contact/);
  });

  it("the source must be the inbox entry's own route; a bad form id is refused before the insert", async () => {
    const inbox = await lead(A, routeA, '9310041');
    await t.db.withTenant(A.tenantId, async (tx) => {
      const one = [{ fieldKey: 'q', values: ['x'], reason: 'no_mapping' as const }];
      await expect(
        recordUnmapped(tx, {
          source: { hostedFormId: hostedA },
          formId: 'f',
          inboxId: inbox,
          contactId: CONTACT_1,
          unmapped: one,
        }),
      ).rejects.toMatchObject({ code: 'invalid_key' });
      await expect(
        recordUnmapped(tx, {
          source: { routeId: routeA },
          formId: 'bad id!',
          inboxId: inbox,
          contactId: CONTACT_1,
          unmapped: one,
        }),
      ).rejects.toMatchObject({ code: 'invalid_key' });
    });
  });

  it('a NUL character is removed instead of failing the lead; samples are cut short', async () => {
    const inbox = await lead(A, routeA, '9310042');
    await t.db.withTenant(A.tenantId, async (tx) => {
      await recordUnmapped(tx, {
        source: { routeId: routeA },
        formId: '2310042',
        inboxId: inbox,
        contactId: CONTACT_1,
        unmapped: [
          {
            fieldKey: 'treatment',
            values: [`Bra${String.fromCharCode(0)}ces ${'x'.repeat(300)}`],
            reason: 'unknown_option',
          },
        ],
      });
      const s = (await listUnmapped(tx, { routeId: routeA })).find((l) => l.formId === '2310042');
      expect(s?.samples[0]?.startsWith('Braces ')).toBe(true);
      expect(s?.samples[0]?.length).toBe(100);
    });
  });

  it('only the checked target is stored (extra keys never become configuration)', async () => {
    await t.db.withTenant(A.tenantId, async (tx) => {
      await setFieldMapping(
        tx,
        { routeId: routeA },
        '2310043',
        'q',
        { kind: 'contact', field: 'phone', note: 'x'.repeat(1000) } as never,
        clock.now(),
      );
      const row = await tx.db
        .selectFrom('inbound.form_field_map')
        .select(['target'])
        .where('form_id', '=', '2310043')
        .executeTakeFirstOrThrow();
      expect(row.target).toEqual({ field: 'phone' });
    });
  });

  it("tenant B cannot write a row that names tenant A's tenant id", async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into inbound.form_field_map (tenant_id, route_id, form_id, field_key, kind)
            values (${A.tenantId}, ${routeB}, 'f', 'k', 'ignore')`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security|foreign key/);
  });
});
