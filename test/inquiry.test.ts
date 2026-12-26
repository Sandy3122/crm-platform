// Inquiry module (M1-11a; PADR-018, 030, 034, 052): one pipeline of stages per tenant whose category is copied into
// the Inquiry's stored outcome; attribution (first touch) is written once in the create transaction and never changed;
// a Contact or a Company can be a Referrer and the credit can be corrected later; an attendee link joins an Inquiry
// to a visit of the same Contact; a merge moves Inquiries and Referrer rows; erasing a Contact deletes the
// identifiers and free text of its Inquiries and keeps source, campaign, stage and outcome; every row stays inside
// its tenant; the locks hold under real concurrency (5 rounds each). Synthetic data only.
//
// Written from the spec (scratchpad m1-11a-spec.md, "Public interface") before the code: the ctx passes the event
// bus and the reporting service as optional extras (`bus`, `reporting`), see the report of the test writer.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { companyErasureHook, createCompany, updateCompany } from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  applyInactivity,
  createInquiry,
  createReferrer,
  ensureInquirySetup,
  getInquiry,
  type InquiryCtx,
  inactivityConfig,
  inquiryErasureHook,
  inquiryMergeMover,
  linkAttendee,
  listInquiries,
  listInquiriesOfContact,
  moveStage,
  previewInactivity,
  StaleInquiryVersion,
  setReferrer,
  touchInquiry,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import { ensureTrackingRows } from '../src/modules/inquiry/tracking-setup.ts';
import { STANDARD_URL_VALUES } from '../src/modules/inquiry/visit.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { catalogueFor, createFieldDefinition } from '../src/platform/fields/index.ts';
import { ProblemError } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { createReporting, createReportingRegistry, reportingImpls } from '../src/platform/reporting/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
const DAY = 86_400_000;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const reporting = createReporting({
  clock,
  registry,
  bus,
  rollups: createReportingRegistry(),
  impls: reportingImpls,
});
const keys = fingerprintKeys(randomBytes(32));
const perms = platformPermissions();
const staff = uuidv7();
const ALL = new Grants(
  [
    'locations.view',
    'contacts.view',
    'retention_hold.view',
    'retention.manage',
    'companies.view',
    'companies.manage',
    'inquiries.view',
    'inquiries.manage',
    'inquiry_settings.manage',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(tenant: T, fn: (c: InquiryCtx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const loc = (tenant: T) => tenant.locationIds[0] as string;
const person = (tenant: T, name: string) =>
  run(tenant, (c) => createContact(c as ContactCtx, { name, locationId: loc(tenant) }));
const inquiry = (tenant: T, contactId: string, extra: Record<string, unknown> = {}) =>
  run(tenant, (c) => createInquiry(c, { contactId, locationId: loc(tenant), ...extra }));
const get = (tenant: T, id: string) => t.db.withTenant(tenant.tenantId, (tx) => getInquiry(tx, id));
const stage = async (tenant: T, key: string) =>
  (await q<{ id: string }>(tenant, sql`select id from inquiry.stage where key = ${key}`))[0]?.id as string;
const lostReason = async (tenant: T, key: string) =>
  (await q<{ id: string }>(tenant, sql`select id from inquiry.lost_reason where key = ${key}`))[0]
    ?.id as string;
const firstTouchText = async (tenant: T, inquiryId: string) =>
  (
    await q<{ j: string }>(
      tenant,
      sql`select row_to_json(f)::text as j from inquiry.first_touch f where inquiry_id = ${inquiryId}`,
    )
  )[0]?.j;
/** Inquiries credited to a Referrer that is their own Contact (must always be none) */
const selfReferrals = async (tenant: T, ids: string[]) =>
  (
    await q<{ id: string }>(
      tenant,
      sql`select i.id from inquiry.inquiry i
          join inquiry.referrer r on r.tenant_id = i.tenant_id and r.id = i.referrer_id
          where r.contact_id = i.contact_id`,
    )
  ).filter((r) => ids.includes(r.id));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof StaleInquiryVersion) return 'stale';
    if (e instanceof ProblemError) return e.code;
    throw e;
  }
};
/** the SQLSTATE of a refused statement */
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

/** A visit of a Contact at the tenant's first Location (attended or only booked). */
async function visit(tenant: T, contactId: string, at: Date, attended: boolean): Promise<string> {
  return t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc(tenant),
        service_id: svc.id,
        starts_at: at,
        ends_at: new Date(at.getTime() + 30 * 60_000),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const a = await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: attended ? 'attended' : 'booked',
        attended_at: attended ? at : null,
        overbook_reason: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return a.id;
  });
}

const pool = () => new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'inquiry', concurrency: 2 });
const drainD = async () => {
  for (let i = 0; i < 50; i++) if ((await pool().runOnce()).length === 0) return;
};

/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Inquiry A', 'AE');
  B = await makeTenant(t.db, 'Inquiry B', 'IN');
  await run(A, (c) => ensureInquirySetup(c));
  await run(B, (c) => ensureInquirySetup(c));
});
afterAll(async () => {
  await t?.dispose();
});

describe('setup and creation', () => {
  it('ensureInquirySetup seeds the stages, lost reasons and sources once; running it again changes nothing', async () => {
    const snap = async () => ({
      stages: await q(
        A,
        sql`select key, category, is_initial, is_inactivity_target from inquiry.stage order by position, key`,
      ),
      reasons: await q(A, sql`select key from inquiry.lost_reason order by key`),
      sources: await q(A, sql`select category from inquiry.source order by category`),
    });
    const first = await snap();
    await run(A, (c) => ensureInquirySetup(c));
    expect(await snap()).toEqual(first);
    expect(first.stages).toEqual([
      { key: 'new', category: 'open', is_initial: true, is_inactivity_target: false },
      { key: 'contacted', category: 'open', is_initial: false, is_inactivity_target: false },
      { key: 'booked', category: 'open', is_initial: false, is_inactivity_target: false },
      { key: 'won', category: 'won', is_initial: false, is_inactivity_target: false },
      { key: 'lost', category: 'lost', is_initial: false, is_inactivity_target: false },
      { key: 'no_response', category: 'lost', is_initial: false, is_inactivity_target: true },
    ]);
    expect(first.reasons.map((r) => r.key)).toEqual(
      ['went_elsewhere', 'no_response_other', 'not_eligible', 'other', 'price'].sort(),
    );
    expect(new Set(first.sources.map((s) => s.category))).toEqual(
      new Set([
        'meta_ads',
        'whatsapp_ad',
        'google_ads',
        'website',
        'referral',
        'walk_in',
        'phone',
        'organic_social',
        'other',
        'unknown',
      ]),
    );
  });

  it('creates an open Inquiry in the initial stage with an "unknown / captured" first touch; feed, audit and event carry ids only', async () => {
    const p = await person(A, 'Brontavel Quessing');
    const i = await inquiry(A, p.id);
    expect(i).toMatchObject({
      contactId: p.id,
      locationId: loc(A),
      stageId: await stage(A, 'new'),
      outcome: 'open',
      closedAt: null,
      outcomeReason: null,
      lostReasonId: null,
      referrerId: null,
      patientKind: 'new',
      version: 1,
      firstTouch: { provenance: 'captured', sourceCategory: 'unknown', organic: false, campaignId: null },
    });
    expect(i.lastActivityAt.getTime()).toBe(clock.now().getTime());
    expect(await get(A, i.id)).toEqual(i);
    const feed = await q<{ entity_type: string; op: string }>(
      A,
      sql`select entity_type, op from platform.change_entry where entity_id = ${i.id}`,
    );
    expect(feed).toEqual([{ entity_type: 'inquiry', op: 'created' }]);
    const audit = await q<{ action: string; data: unknown }>(
      A,
      sql`select action, data from platform.audit_log where entity_id = ${i.id}`,
    );
    expect(audit.map((a) => a.action)).toEqual(['inquiry.created']);
    expect(JSON.stringify(audit)).not.toMatch(/Brontavel|Quessing/);
    const events = await q<{ type: string }>(
      A,
      sql`select type from platform.business_event where entity_id = ${i.id}`,
    );
    expect(events.map((e) => e.type)).toEqual(['inquiry.created']);
    // listed by Contact and by filter
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, p.id))).map((x) => x.id),
    ).toEqual([i.id]);
    const listed = await t.db.withTenant(A.tenantId, (tx) =>
      listInquiries(tx, { limit: 200, locations: 'all', contactId: p.id, outcome: 'open' }),
    );
    expect(JSON.stringify(listed)).toContain(i.id);
  });

  it('patient kind: "existing" when the Contact attended a visit before, else "new"; stored once and never recomputed', async () => {
    const known = await person(A, 'Known Patient Ilvarro');
    await visit(A, known.id, new Date(clock.now().getTime() - 40 * DAY), true);
    const fresh = await person(A, 'Fresh Patient Ormelda');
    await visit(A, fresh.id, new Date(clock.now().getTime() - 2 * DAY), false); // booked only: still new
    const iKnown = await inquiry(A, known.id);
    const iFresh = await inquiry(A, fresh.id);
    expect([iKnown.patientKind, iFresh.patientKind]).toEqual(['existing', 'new']);
    // an explicit value is kept as given
    expect((await inquiry(A, fresh.id, { patientKind: 'existing' })).patientKind).toBe('existing');
    // a later attended visit does not change the stored kind
    await visit(A, fresh.id, clock.now(), true);
    await run(A, (c) => touchInquiry(c, iFresh.id));
    await run(A, (c) => updateInquiry(c, iFresh.id, { assigneeMembershipId: A.adminMembershipId as string }));
    expect((await get(A, iFresh.id))?.patientKind).toBe('new');
    // mutation case: the column cannot be written by the application role at all
    expect(
      await pgCode(q(A, sql`update inquiry.inquiry set patient_kind = 'existing' where id = ${iFresh.id}`)),
    ).toBe('42501');
  });

  it('refuses an erased, a merged or an unknown Contact, and an unknown Location', async () => {
    const gone = await person(A, 'Gone Before Inquiry');
    await run(A, (c) => eraseContact(c as ContactCtx, gone.id, { keys, grants: ALL }));
    expect(await code(inquiry(A, gone.id))).toBe('record_erased');
    const dup = await person(A, 'Dup Before Inquiry');
    const keep = await person(A, 'Keep Before Inquiry');
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    expect(await code(inquiry(A, dup.id))).toBe('record_merged');
    expect(await code(inquiry(A, uuidv7()))).toBe('not_found');
    await expect(
      run(A, (c) => createInquiry(c, { contactId: keep.id, locationId: uuidv7() })),
    ).rejects.toThrow();
    expect(await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, gone.id))).toEqual([]);
  });

  it('refuses an unknown source category, a malformed provenance and a malformed ad code', async () => {
    const p = await person(A, 'Bad Source Tester');
    for (const bad of [
      { sourceCategory: 'billboard_on_mars' },
      { provenance: 'imported:Not A Code' },
      { provenance: 'guessed' },
      { sourceCategory: 'meta_ads', campaignId: 'has spaces and; semicolons' },
      { sourceCategory: 'meta_ads', adId: 'x'.repeat(101) },
      { sourceCategory: 'meta_ads', adId: '1202 0000 0003' },
      { sourceCategory: 'google_ads', adsetId: '98765/4321' },
      { sourceCategory: 'meta_ads', formId: 'form#4455' },
    ])
      await expect(inquiry(A, p.id, bad), JSON.stringify(bad)).rejects.toThrow();
    expect(await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, p.id))).toEqual([]);
  });

  it('all-digit ad codes (as Meta and Google issue them) are accepted, stored as given and read back', async () => {
    const p = await person(A, 'Digit Codes Tester');
    const i = await inquiry(A, p.id, {
      sourceCategory: 'meta_ads',
      campaignId: '120200000000001',
      adsetId: '120200000000002',
      adId: '120200000000003',
      formId: '4455',
    });
    const expected = {
      campaignId: '120200000000001',
      adsetId: '120200000000002',
      adId: '120200000000003',
      formId: '4455',
    };
    expect(i.firstTouch).toMatchObject(expected);
    expect((await get(A, i.id))?.firstTouch).toMatchObject(expected);
    const stored = await q(
      A,
      sql`select campaign_id, adset_id, ad_id, form_id from inquiry.first_touch where inquiry_id = ${i.id}`,
    );
    expect(stored).toEqual([
      {
        campaign_id: '120200000000001',
        adset_id: '120200000000002',
        ad_id: '120200000000003',
        form_id: '4455',
      },
    ]);
  });
});

describe('attribution is written once', () => {
  it('the application role cannot update or delete a first touch, nor write a second one', async () => {
    const p = await person(A, 'Write Once Tester');
    const i = await inquiry(A, p.id, {
      sourceCategory: 'website',
      identifiers: { ctwaClid: 'ARAkWriteOnceClid01', metaLeadId: 'lead55500123' },
    });
    expect(
      await pgCode(
        q(A, sql`update inquiry.first_touch set source_category = 'phone' where inquiry_id = ${i.id}`),
      ),
    ).toBe('42501');
    expect(await pgCode(q(A, sql`delete from inquiry.first_touch where inquiry_id = ${i.id}`))).toBe('42501');
    expect(
      await pgCode(
        q(
          A,
          sql`insert into inquiry.first_touch (inquiry_id, provenance, source_category, organic, captured_at)
              values (${i.id}, 'captured', 'phone', false, ${clock.now()})`,
        ),
      ),
    ).toBe('23505');
    // identifiers are erasable (delete) but never rewritten; history rows are append-only
    expect(
      await pgCode(
        q(A, sql`update inquiry.first_touch_identifier set meta_lead_id = 'x' where inquiry_id = ${i.id}`),
      ),
    ).toBe('42501');
    // M16-02: the WhatsApp click id is a click id like the others: another value stays refused, emptying it is allowed
    const clid = () =>
      q<{ ctwa_clid: string | null }>(
        A,
        sql`select ctwa_clid from inquiry.first_touch_identifier where inquiry_id = ${i.id}`,
      );
    expect(await clid()).toEqual([{ ctwa_clid: 'ARAkWriteOnceClid01' }]);
    expect(
      await pgCode(
        q(A, sql`update inquiry.first_touch_identifier set ctwa_clid = 'x' where inquiry_id = ${i.id}`),
      ),
    ).not.toBe('ok');
    expect(await clid()).toEqual([{ ctwa_clid: 'ARAkWriteOnceClid01' }]);
    expect(
      await pgCode(
        q(A, sql`update inquiry.first_touch_identifier set ctwa_clid = null where inquiry_id = ${i.id}`),
      ),
    ).toBe('ok');
    expect(await clid()).toEqual([{ ctwa_clid: null }]);
    expect(
      await pgCode(
        q(A, sql`update inquiry.first_touch_identifier set ctwa_clid = 'y' where inquiry_id = ${i.id}`),
      ),
    ).not.toBe('ok'); // an empty place is not filled either
    expect(await clid()).toEqual([{ ctwa_clid: null }]);
    expect(
      (
        await q<{ meta_lead_id: string }>(
          A,
          sql`select meta_lead_id from inquiry.first_touch_identifier where inquiry_id = ${i.id}`,
        )
      )[0]?.meta_lead_id,
    ).toBe('lead55500123');
    expect(
      await pgCode(
        q(A, sql`update inquiry.stage_change set changed_at = changed_at where inquiry_id = ${i.id}`),
      ),
    ).toBe('42501');
    expect((await get(A, i.id))?.firstTouch.sourceCategory).toBe('website');
  });

  it('touchInquiry and an update move last activity and leave the first touch byte-identical', async () => {
    const p = await person(A, 'Touch Tester Pellucine');
    const i = await inquiry(A, p.id, {
      sourceCategory: 'meta_ads',
      campaignId: 'cmp_120200000000001',
      adsetId: 'set_120200000000002',
      adId: 'ad_120200000000003',
      formId: 'form_7731',
      waSourceType: 'ad',
    });
    const before = await firstTouchText(A, i.id);
    expect(before).toContain('ad_120200000000003');
    clock.advance(60_000);
    await run(A, (c) => touchInquiry(c, i.id));
    const touched = await get(A, i.id);
    expect(touched?.lastActivityAt.getTime()).toBe(clock.now().getTime());
    expect(touched?.version).toBe(i.version); // a touch is not a change of the record
    clock.advance(60_000);
    const updated = await run(A, (c) =>
      updateInquiry(c, i.id, {
        assigneeMembershipId: A.adminMembershipId as string,
        expectedVersion: i.version,
      }),
    );
    expect(updated.version).toBe(i.version + 1);
    expect(updated.lastActivityAt.getTime()).toBe(clock.now().getTime());
    expect(updated.firstTouch).toEqual(i.firstTouch);
    expect(await firstTouchText(A, i.id)).toBe(before);
    // updateInquiry has no way to write attribution or patient kind: an extra field is ignored or refused
    const sneaky = await code(
      run(A, (c) => updateInquiry(c, i.id, { sourceCategory: 'phone', patientKind: 'existing' } as never)),
    );
    expect(['ok', 'bad_request']).toContain(sneaky);
    expect(await firstTouchText(A, i.id)).toBe(before);
    expect((await get(A, i.id))?.patientKind).toBe(i.patientKind);
  });

  it('an unmappable import value becomes "unknown" with provenance imported:<system>; the raw value stays in the identifier table only', async () => {
    const p = await person(A, 'Imported Lead Tavrin');
    const i = await inquiry(A, p.id, {
      provenance: 'imported:legacy_crm',
      identifiers: { rawSourceValue: 'Poster near the Glimmerbay metro' },
    });
    expect(i.firstTouch).toMatchObject({ provenance: 'imported:legacy_crm', sourceCategory: 'unknown' });
    expect(JSON.stringify(i)).not.toContain('Glimmerbay');
    const ident = await q<{ raw_source_value: string }>(
      A,
      sql`select raw_source_value from inquiry.first_touch_identifier where inquiry_id = ${i.id}`,
    );
    expect(ident).toEqual([{ raw_source_value: 'Poster near the Glimmerbay metro' }]);
    expect(await firstTouchText(A, i.id)).not.toContain('Glimmerbay');
  });

  it('click ids and lead ids are stored apart and never returned with the Inquiry', async () => {
    const p = await person(A, 'Click Id Tester');
    const i = await inquiry(A, p.id, {
      sourceCategory: 'whatsapp_ad',
      campaignId: 'cmp_9001',
      waSourceType: 'ad',
      identifiers: {
        ctwaClid: 'ARAkTestClidQwv0001',
        metaLeadId: 'lead55500001',
        waSourceUrl: 'https://example.com/ad/qwv0001',
        waHeadline: 'Shimmerdent spring offer',
      },
    });
    expect(i.firstTouch).toMatchObject({ sourceCategory: 'whatsapp_ad', campaignId: 'cmp_9001' });
    const shown = JSON.stringify([i, await get(A, i.id)]);
    for (const secret of ['ARAkTestClidQwv0001', 'lead55500001', 'qwv0001', 'Shimmerdent'])
      expect(shown).not.toContain(secret);
  });
});

describe('stages and the stored outcome', () => {
  it('a move copies the stage category into the outcome; lost needs a reason; reopening clears the outcome; history and events follow', async () => {
    const p = await person(A, 'Stage Mover Elquist');
    const i = await inquiry(A, p.id);
    clock.advance(60_000);
    const contactedId = await stage(A, 'contacted');
    const contacted = await run(A, (c) => moveStage(c, i.id, { stageId: contactedId }));
    expect(contacted).toMatchObject({ outcome: 'open', closedAt: null, version: 2 });
    expect(contacted.lastActivityAt.getTime()).toBe(clock.now().getTime());
    const wonId = await stage(A, 'won');
    const priceId = await lostReason(A, 'price');
    expect(await code(run(A, (c) => moveStage(c, i.id, { stageId: wonId, lostReasonId: priceId })))).toBe(
      'lost_reason_not_allowed',
    );
    const won = await run(A, (c) => moveStage(c, i.id, { stageId: wonId, expectedVersion: 2 }));
    expect(won).toMatchObject({ outcome: 'won', outcomeReason: 'explicit', lostReasonId: null, version: 3 });
    expect(won.closedAt?.getTime()).toBe(clock.now().getTime());
    // reopening is allowed and clears the outcome fields
    const reopened = await run(A, (c) => moveStage(c, i.id, { stageId: contactedId }));
    expect(reopened).toMatchObject({
      outcome: 'open',
      closedAt: null,
      outcomeReason: null,
      lostReasonId: null,
    });
    const lostId = await stage(A, 'lost');
    expect(await code(run(A, (c) => moveStage(c, i.id, { stageId: lostId })))).toBe('lost_reason_required');
    const price = await lostReason(A, 'price');
    const lost = await run(A, (c) => moveStage(c, i.id, { stageId: lostId, lostReasonId: price }));
    expect(lost).toMatchObject({ outcome: 'lost', outcomeReason: 'explicit', lostReasonId: price });

    const history = await q<{ to_stage_id: string; outcome: string; origin: string }>(
      A,
      sql`select to_stage_id, outcome, origin from inquiry.stage_change where inquiry_id = ${i.id} order by changed_at, id`,
    );
    expect(history.map((h) => h.outcome)).toEqual(['open', 'won', 'open', 'lost']);
    expect(history.every((h) => h.origin === 'user')).toBe(true);
    const events = await q<{ type: string }>(
      A,
      sql`select type from platform.business_event where entity_id = ${i.id} and type = 'inquiry.stage_changed'`,
    );
    expect(events).toHaveLength(4);
    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${i.id}`,
    );
    expect(feed.filter((f) => f.op === 'updated')).toHaveLength(4);
  });

  it('a retired stage refuses new moves (inquiry_stage_retired); a stale version is refused; the category cannot be changed', async () => {
    const p = await person(A, 'Retired Stage Tester');
    const i = await inquiry(A, p.id);
    const extra = (
      await q<{ id: string }>(
        A,
        sql`insert into inquiry.stage (key, label, category, position, is_initial, is_inactivity_target, version, created_at, updated_at)
            values ('waiting_list', 'Waiting list', 'open', 50, false, false, 1, ${clock.now()}, ${clock.now()}) returning id`,
      )
    )[0]?.id as string;
    await q(A, sql`update inquiry.stage set retired_at = ${clock.now()} where id = ${extra}`);
    expect(await code(run(A, (c) => moveStage(c, i.id, { stageId: extra })))).toBe('inquiry_stage_retired');
    const contactedId = await stage(A, 'contacted');
    expect(await code(run(A, (c) => moveStage(c, i.id, { stageId: contactedId, expectedVersion: 7 })))).toBe(
      'stale',
    );
    expect((await get(A, i.id))?.version).toBe(1);
    // the category is not writable by the application role (only a new stage changes the meaning)
    expect(await pgCode(q(A, sql`update inquiry.stage set category = 'won' where id = ${extra}`))).toBe(
      '42501',
    );
  });

  it('with no active initial stage, createInquiry answers a problem, not a raw database error', async () => {
    const C = await makeTenant(t.db, 'Inquiry No Initial', 'AE');
    await run(C, (c) => ensureInquirySetup(c));
    await q(
      C,
      sql`update inquiry.stage set retired_at = ${clock.now()}, is_initial = false where is_initial`,
    );
    const p = await person(C, 'No Initial Lead');
    const got = await code(inquiry(C, p.id)); // code() rethrows anything that is not a ProblemError
    expect(got).not.toBe('ok');
    expect(await t.db.withTenant(C.tenantId, (tx) => listInquiriesOfContact(tx, p.id))).toEqual([]);
  });

  it('the database keeps one initial stage and one inactivity target; initial is open, the target is lost; no lost reason is called "inactivity"', async () => {
    const now = clock.now();
    const ins = (key: string, category: string, initial: boolean, target: boolean) =>
      pgCode(
        q(
          A,
          sql`insert into inquiry.stage (key, label, category, position, is_initial, is_inactivity_target, version, created_at, updated_at)
              values (${key}, 'X', ${category}, 99, ${initial}, ${target}, 1, ${now}, ${now})`,
        ),
      );
    expect(await ins('second_initial', 'open', true, false)).toBe('23505');
    expect(await ins('second_target', 'lost', false, true)).toBe('23505');
    expect(await ins('initial_lost', 'lost', true, false)).toBe('23514');
    expect(await ins('target_open', 'open', false, true)).toBe('23514');
    expect(await ins('Bad Key', 'open', false, false)).toBe('23514');
    expect(
      await pgCode(
        q(
          A,
          sql`insert into inquiry.lost_reason (key, label, version, created_at) values ('inactivity', 'X', 1, ${now})`,
        ),
      ),
    ).toBe('23514');
  });
});

describe('Referrers', () => {
  it('a Contact or a Company can be a Referrer; the credit can be set, corrected and cleared; each change is recorded', async () => {
    const lead = await person(A, 'Referred Lead Navolin');
    const friend = await person(A, 'Referring Friend Castrel');
    const co = await run(A, (c) => createCompany(c as ContactCtx, { name: 'Referring Gym Halvorn' }));
    const rFriend = await run(A, (c) => createReferrer(c, { contactId: friend.id }));
    const rCo = await run(A, (c) => createReferrer(c, { companyId: co.id }));
    const i = await inquiry(A, lead.id);
    const a = await run(A, (c) => setReferrer(c, i.id, { referrerId: rFriend.id }));
    expect(a).toMatchObject({ referrerId: rFriend.id, version: 2 });
    const b = await run(A, (c) => setReferrer(c, i.id, { referrerId: rCo.id, expectedVersion: 2 }));
    expect(b.referrerId).toBe(rCo.id);
    expect(await code(run(A, (c) => setReferrer(c, i.id, { referrerId: null, expectedVersion: 2 })))).toBe(
      'stale',
    );
    const cleared = await run(A, (c) => setReferrer(c, i.id, { referrerId: null }));
    expect(cleared.referrerId).toBeNull();
    const changes = await q<{ from_referrer_id: string | null; to_referrer_id: string | null }>(
      A,
      sql`select from_referrer_id, to_referrer_id from inquiry.referrer_change where inquiry_id = ${i.id} order by changed_at, id`,
    );
    expect(changes).toEqual([
      { from_referrer_id: null, to_referrer_id: rFriend.id },
      { from_referrer_id: rFriend.id, to_referrer_id: rCo.id },
      { from_referrer_id: rCo.id, to_referrer_id: null },
    ]);
    const events = await q(
      A,
      sql`select 1 from platform.business_event where entity_id = ${i.id} and type = 'inquiry.referrer_changed'`,
    );
    expect(events).toHaveLength(3);
    // the first touch is untouched by referrer changes: credit and source are separate facts
    expect((await get(A, i.id))?.firstTouch.sourceCategory).toBe('unknown');
    // the database: one Referrer row per Contact, exactly one of Contact or Company
    expect(
      await pgCode(
        q(
          A,
          sql`insert into inquiry.referrer (contact_id, status, version, created_at) values (${friend.id}, 'active', 1, ${clock.now()})`,
        ),
      ),
    ).toBe('23505');
    expect(
      await pgCode(
        q(
          A,
          sql`insert into inquiry.referrer (contact_id, company_id, status, version, created_at)
              values (${lead.id}, ${co.id}, 'active', 1, ${clock.now()})`,
        ),
      ),
    ).toBe('23514');
  });

  it('refuses the Inquiry’s own Contact as Referrer, a retired Referrer and an archived Company', async () => {
    const self = await person(A, 'Self Referrer Dovrane');
    const i = await inquiry(A, self.id);
    const rSelf = await run(A, (c) => createReferrer(c, { contactId: self.id }));
    expect(await code(run(A, (c) => setReferrer(c, i.id, { referrerId: rSelf.id })))).toBe(
      'referrer_is_self',
    );
    const old = await person(A, 'Retired Referrer Wenlow');
    const rOld = await run(A, (c) => createReferrer(c, { contactId: old.id }));
    await q(
      A,
      sql`update inquiry.referrer set status = 'retired', version = version + 1 where id = ${rOld.id}`,
    );
    expect(await code(run(A, (c) => setReferrer(c, i.id, { referrerId: rOld.id })))).toBe('referrer_retired');
    const co = await run(A, (c) => createCompany(c as ContactCtx, { name: 'Archived Referrer Co' }));
    await run(A, (c) => updateCompany(c as ContactCtx, co.id, { archived: true }));
    expect(await code(run(A, (c) => createReferrer(c, { companyId: co.id })))).toBe('company_archived');
    expect(await code(run(A, (c) => createReferrer(c, { contactId: uuidv7() })))).toBe('not_found');
    expect(await code(run(A, (c) => setReferrer(c, i.id, { referrerId: uuidv7() })))).toBe('not_found');
    expect((await get(A, i.id))?.referrerId).toBeNull();
  });
});

describe('attendee links', () => {
  it('links a visit of the same Contact once; another Contact’s visit and a second Inquiry are refused', async () => {
    const p = await person(A, 'Linked Visitor Sarnow');
    const other = await person(A, 'Other Visitor Pell');
    const i = await inquiry(A, p.id);
    const i2 = await inquiry(A, p.id);
    const att = await visit(A, p.id, clock.now(), false);
    clock.advance(60_000);
    expect(await run(A, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }))).toEqual({
      changed: true,
    });
    expect((await get(A, i.id))?.lastActivityAt.getTime()).toBe(clock.now().getTime());
    expect(await run(A, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }))).toEqual({
      changed: false,
    });
    expect(
      await code(
        run(A, (c) => linkAttendee(c, i2.id, { bookingAttendeeId: att, method: 'staff_confirmed' })),
      ),
    ).toBe('attendee_already_linked');
    const foreignVisit = await visit(A, other.id, clock.now(), false);
    expect(
      await code(run(A, (c) => linkAttendee(c, i.id, { bookingAttendeeId: foreignVisit, method: 'exact' }))),
    ).toBe('attendee_contact_mismatch');
    expect(
      await code(run(A, (c) => linkAttendee(c, i.id, { bookingAttendeeId: uuidv7(), method: 'exact' }))),
    ).toBe('not_found');
    const spare = await visit(A, p.id, clock.now(), false);
    await expect(
      run(A, (c) => linkAttendee(c, i.id, { bookingAttendeeId: spare, method: 'guessed' as never })),
    ).rejects.toThrow();
    const links = await q<{ method: string }>(
      A,
      sql`select method from inquiry.attendee_link where inquiry_id = ${i.id}`,
    );
    expect(links).toEqual([{ method: 'exact' }]);
    const events = await q(
      A,
      sql`select 1 from platform.business_event where entity_id = ${i.id} and type = 'inquiry.linked'`,
    );
    expect(events).toHaveLength(1);
  });
});

describe('merge and erasure', () => {
  it('a merge moves the loser’s Inquiries (attribution and patient kind stay) and repoints its Referrer row', async () => {
    const dup = await person(A, 'Merge Dup Ferrowin');
    const keep = await person(A, 'Merge Keep Ferrowin');
    const third = await person(A, 'Merge Third Lead');
    await visit(A, dup.id, new Date(clock.now().getTime() - 90 * DAY), true);
    const own = await inquiry(A, dup.id, { sourceCategory: 'google_ads', campaignId: 'gads_77' });
    expect(own.patientKind).toBe('existing');
    const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
    const credited = await inquiry(A, third.id);
    await run(A, (c) => setReferrer(c, credited.id, { referrerId: rDup.id }));
    const touchBefore = await firstTouchText(A, own.id);
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    const done = await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    expect(done.moved).toMatchObject({ inquiries: 1 });
    const moved = await get(A, own.id);
    expect(moved).toMatchObject({ contactId: keep.id, patientKind: 'existing', version: own.version + 1 });
    expect(await firstTouchText(A, own.id)).toBe(touchBefore);
    const ref = await q<{ contact_id: string; status: string }>(
      A,
      sql`select contact_id, status from inquiry.referrer where id = ${rDup.id}`,
    );
    expect(ref).toEqual([{ contact_id: keep.id, status: 'active' }]);
    expect((await get(A, credited.id))?.referrerId).toBe(rDup.id);
    expect(
      (await t.db.withTenant(A.tenantId, (tx) => listInquiriesOfContact(tx, keep.id))).map((x) => x.id),
    ).toEqual([own.id]);
  });

  it('when both are Referrers, the loser’s credits move to the survivor’s Referrer and the loser’s is retired', async () => {
    const dup = await person(A, 'Both Ref Dup Ossel');
    const keep = await person(A, 'Both Ref Keep Ossel');
    const lead = await person(A, 'Both Ref Lead');
    const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
    const rKeep = await run(A, (c) => createReferrer(c, { contactId: keep.id }));
    const i = await inquiry(A, lead.id);
    await run(A, (c) => setReferrer(c, i.id, { referrerId: rDup.id }));
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    const done = await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    expect(done.moved).toMatchObject({ referrer_credits: 1 });
    expect((await get(A, i.id))?.referrerId).toBe(rKeep.id);
    const rows = await q<{ id: string; status: string }>(
      A,
      sql`select id, status from inquiry.referrer where id in (${rDup.id}, ${rKeep.id}) order by status`,
    );
    expect(rows).toEqual([
      { id: rKeep.id, status: 'active' },
      { id: rDup.id, status: 'retired' },
    ]);
    const changes = await q<{ from_referrer_id: string; to_referrer_id: string; origin: string }>(
      A,
      sql`select from_referrer_id, to_referrer_id, origin from inquiry.referrer_change where inquiry_id = ${i.id} order by changed_at, id`,
    );
    expect(changes.at(-1)).toMatchObject({ from_referrer_id: rDup.id, to_referrer_id: rKeep.id });
  });

  it('self-referral after a merge (survivor has no Referrer): the survivor’s Inquiry credited to the loser is cleared, recorded with origin system', async () => {
    const dup = await person(A, 'Self Merge Dup Ravel');
    const keep = await person(A, 'Self Merge Keep Ravel');
    const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
    const own = await inquiry(A, keep.id);
    await run(A, (c) => setReferrer(c, own.id, { referrerId: rDup.id }));
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    // the loser's Referrer row now belongs to the survivor, so the credit would be self-referral
    expect((await get(A, own.id))?.referrerId).toBeNull();
    expect(await selfReferrals(A, [own.id])).toEqual([]);
    const last = await q<{ from_referrer_id: string; to_referrer_id: string | null; origin: string }>(
      A,
      sql`select from_referrer_id, to_referrer_id, origin from inquiry.referrer_change
          where inquiry_id = ${own.id} order by changed_at desc, id desc limit 1`,
    );
    expect(last).toEqual([{ from_referrer_id: rDup.id, to_referrer_id: null, origin: 'system' }]);
  });

  it('self-referral after a merge (both are Referrers): credits that would land on their own Contact are cleared', async () => {
    const dup = await person(A, 'Self Both Dup Ravel');
    const keep = await person(A, 'Self Both Keep Ravel');
    const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
    const rKeep = await run(A, (c) => createReferrer(c, { contactId: keep.id }));
    const keepOwn = await inquiry(A, keep.id); // credited to the loser: would move to the survivor's own Referrer
    await run(A, (c) => setReferrer(c, keepOwn.id, { referrerId: rDup.id }));
    const dupOwn = await inquiry(A, dup.id); // credited to the survivor: becomes the survivor's own Inquiry
    await run(A, (c) => setReferrer(c, dupOwn.id, { referrerId: rKeep.id }));
    const other = await inquiry(A, (await person(A, 'Self Both Other Lead')).id);
    await run(A, (c) => setReferrer(c, other.id, { referrerId: rDup.id }));
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    expect(await selfReferrals(A, [keepOwn.id, dupOwn.id, other.id])).toEqual([]);
    expect((await get(A, keepOwn.id))?.referrerId).toBeNull();
    expect((await get(A, dupOwn.id))?.referrerId).toBeNull();
    expect((await get(A, other.id))?.referrerId).toBe(rKeep.id); // a real credit still moves
    for (const id of [keepOwn.id, dupOwn.id]) {
      const last = await q<{ to_referrer_id: string | null; origin: string }>(
        A,
        sql`select to_referrer_id, origin from inquiry.referrer_change
            where inquiry_id = ${id} order by changed_at desc, id desc limit 1`,
      );
      expect(last, id).toEqual([{ to_referrer_id: null, origin: 'system' }]);
    }
  });

  it('erasure deletes identifiers and free-text custom values (a scan of every table finds none) and keeps source, campaign, stage and outcome', async () => {
    const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
    const { note, chairs } = await t.db.withTenant(A.tenantId, async (tx) => ({
      note: await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'inquiry',
        key: 'intake_note',
        label: 'Intake note',
        type: 'text',
        permission: 'locations.view',
      }),
      chairs: await createFieldDefinition(tx, clock, perms, actor, {
        entityType: 'inquiry',
        key: 'chairs_wanted',
        label: 'Chairs wanted',
        type: 'choice',
        options: [{ label: 'One' }, { label: 'Several' }],
        permission: 'locations.view',
        erasureClass: 'keep_for_counts',
      }),
    }));
    const several = chairs.options[1]?.id as string;
    const p = await person(A, 'Vexmoor Quillane');
    const i = await t.db.withTenant(A.tenantId, async (tx) =>
      createInquiry(ctx(tx), {
        contactId: p.id,
        locationId: loc(A),
        sourceCategory: 'whatsapp_ad',
        campaignId: 'cmp_erase_42',
        adId: 'ad_erase_43',
        identifiers: {
          ctwaClid: 'ARAkEraseClidZq9901',
          metaLeadId: 'lead77700991',
          waSourceUrl: 'https://example.com/ad/zq9901',
          waHeadline: 'Quorbright aligner promise',
          rawSourceValue: 'Quorbright raw value',
        },
        custom: {
          changes: { [note.id]: 'mentions zyxomantic braces', [chairs.id]: several },
          grants: ALL,
          catalogue: await catalogueFor(tx, perms, 'inquiry'),
        },
      }),
    );
    const wonId = await stage(A, 'won');
    await run(A, (c) => moveStage(c, i.id, { stageId: wonId }));
    const needles = ['ARAkEraseClidZq9901', 'lead77700991', 'zq9901', 'Quorbright', 'zyxomantic'];
    const before = await scan(needles);
    // the scan is trusted because it finds the values first
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining(['inquiry.first_touch_identifier', 'inquiry.inquiry']),
    );
    await run(A, (c) =>
      eraseContact(c as ContactCtx, p.id, {
        keys,
        grants: ALL,
        hooks: [companyErasureHook, inquiryErasureHook],
      }),
    );
    await drainD();
    expect(await scan(needles)).toEqual({});
    const after = await get(A, i.id);
    expect(after).toMatchObject({
      stageId: await stage(A, 'won'),
      outcome: 'won',
      customValues: { [chairs.id]: several },
      firstTouch: { sourceCategory: 'whatsapp_ad', campaignId: 'cmp_erase_42', adId: 'ad_erase_43' },
    });
    expect(after?.closedAt).not.toBeNull();
    const feed = await q<{ op: string }>(
      A,
      sql`select op from platform.change_entry where entity_id = ${i.id}`,
    );
    expect(feed.at(-1)?.op).toBe('updated');
    const audit = await q<{ data: unknown }>(
      A,
      sql`select data from platform.audit_log where action = 'contact.erasure_hooks'`,
    );
    expect(JSON.stringify(audit)).toMatch(/inquir/);
  });
});

describe('isolation', () => {
  it('tenant B sees none of A’s inquiry rows in any table, and sees its own', async () => {
    const fill = async (tenant: T, tag: string) => {
      const p = await person(tenant, `Iso Lead ${tag}`);
      const friend = await person(tenant, `Iso Friend ${tag}`);
      const r = await run(tenant, (c) => createReferrer(c, { contactId: friend.id }));
      const i = await inquiry(tenant, p.id, {
        sourceCategory: 'meta_ads',
        identifiers: { ctwaClid: `ARAkIso${tag}` },
        // M16-02: a lead with a visit, so the two visit tables hold rows too
        visit: {
          visitorId: `v_iso_${tag}`,
          first: {
            page: `https://example.com/iso-${tag}`,
            values: { utm_source: `iso${tag}`, msclkid: `MsclkidIso${tag}` },
          },
          latest: { values: { utm_source: `iso${tag}` } },
          clickIds: { gclid: `GclidIso${tag}` },
          // M16-03a: the click id of another platform is kept (a row of inquiry.touch_click_id)
          keep: new Set([...STANDARD_URL_VALUES, 'msclkid']),
        },
      });
      // M16-03a: the starting URL values and rules, a name seen and a map, so the five new tables hold rows too
      const sys = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
      await t.db.withTenant(tenant.tenantId, (tx) => ensureTrackingRows(tx, clock, sys));
      const interest = await t.db.withTenant(tenant.tenantId, (tx) =>
        createFieldDefinition(tx, clock, perms, sys, {
          entityType: 'inquiry',
          key: `interest_${tag.toLowerCase()}`,
          label: 'Interest',
          type: 'choice',
          options: [{ label: 'Implants' }],
          permission: 'locations.view',
          filterable: true,
        }),
      );
      await q(
        tenant,
        sql`insert into inquiry.url_name_seen (name, first_seen_at, last_seen_at)
            values (${`seen_${tag.toLowerCase()}`}, ${clock.now()}, ${clock.now()})`,
      );
      await q(
        tenant,
        sql`insert into inquiry.url_value_map (id, url_name, field_id, option_id, match, pattern, position)
            values (${uuidv7()}, 'utm_content', ${interest.id}, 'implants', 'exact', ${`implants-${tag}`}, 0)`,
      );
      // M16-16: a typed ad cost, so inquiry.campaign_cost holds a row in each tenant
      await q(
        tenant,
        sql`insert into inquiry.campaign_cost (field_id, option_id, month, currency, amount_minor)
            values (${interest.id}, 'implants', ${'2026-12-01'}, 'AED', 100)`,
      );
      await run(tenant, (c) => setReferrer(c, i.id, { referrerId: r.id }));
      const contactedId = await stage(tenant, 'contacted');
      await run(tenant, (c) => moveStage(c, i.id, { stageId: contactedId }));
      const att = await visit(tenant, p.id, clock.now(), false);
      await run(tenant, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }));
      // M1-11b: an inactivity preview (with an item) and a change, so the three new tables hold rows too
      await q(
        tenant,
        sql`update inquiry.inquiry set last_activity_at = ${new Date(clock.now().getTime() - 200 * DAY)} where id = ${i.id}`,
      );
      const pv = await run(tenant, (c) => previewInactivity(c, inactivityConfig(), 60));
      await run(tenant, (c) =>
        applyInactivity(c, inactivityConfig(), { previewId: pv.previewId, mode: 'forward' }),
      );
      // UI1-10: a finished bulk change with one item, so the two bulk tables hold rows too
      await q(
        tenant,
        sql`with job as (
              insert into inquiry.bulk_job (state, stage_id, ids, planned, changed, started_by, started_at, finished_at)
              values ('done', ${contactedId}, array[${i.id}]::uuid[], 1, 1, ${uuidv7()}, ${clock.now()}, ${clock.now()})
              returning id)
            insert into inquiry.bulk_job_item (job_id, inquiry_id, outcome)
            select id, ${i.id}, 'changed' from job`,
      );
      return { p, friend, r, i, att };
    };
    const a = await fill(A, 'A');
    const b = await fill(B, 'B');
    const tables = (
      await q<{ name: string }>(
        B,
        sql`select table_name as name from information_schema.tables
            where table_schema = 'inquiry' and table_type = 'BASE TABLE' order by 1`,
      )
    ).map((x) => x.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        'stage',
        'lost_reason',
        'source',
        'referrer',
        'inquiry',
        'first_touch',
        'first_touch_identifier',
        'touch',
        'touch_value',
        // M16-03a
        'url_value',
        'url_name_seen',
        'url_value_map',
        'source_rule',
        'touch_click_id',
        'stage_change',
        'referrer_change',
        'attendee_link',
        'campaign_cost',
        'inactivity_preview',
        'inactivity_preview_item',
        'inactivity_change',
        'bulk_job',
        'bulk_job_item',
      ]),
    );
    for (const name of tables) {
      const tbl = sql.table(`inquiry.${name}`);
      const own = await q<{ n: number }>(B, sql`select count(*)::int as n from ${tbl}`);
      const foreign = await q<{ n: number }>(
        B,
        sql`select count(*)::int as n from ${tbl} where tenant_id <> ${B.tenantId}`,
      );
      expect(own[0]?.n, `B's own rows in ${name}`).toBeGreaterThan(0);
      expect(foreign[0]?.n, `A's rows visible to B in ${name}`).toBe(0);
    }
    // the module's reads and commands answer like an unknown record
    expect(await get(B, a.i.id)).toBeUndefined();
    expect(await get(B, b.i.id)).toMatchObject({ id: b.i.id });
    const listB = await t.db.withTenant(B.tenantId, (tx) =>
      listInquiries(tx, { limit: 200, locations: 'all' }),
    );
    expect(JSON.stringify(listB)).toContain(b.i.id);
    expect(JSON.stringify(listB)).not.toContain(a.i.id);
    expect(await t.db.withTenant(B.tenantId, (tx) => listInquiriesOfContact(tx, a.p.id))).toEqual([]);
    const wonB = await stage(B, 'won');
    const attempts: [string, () => Promise<unknown>][] = [
      ['moveStage', () => run(B, (c) => moveStage(c, a.i.id, { stageId: wonB }))],
      ['setReferrer A', () => run(B, (c) => setReferrer(c, a.i.id, { referrerId: null }))],
      ['setReferrer to A', () => run(B, (c) => setReferrer(c, b.i.id, { referrerId: a.r.id }))],
      ['touch', () => run(B, (c) => touchInquiry(c, a.i.id))],
      ['update', () => run(B, (c) => updateInquiry(c, a.i.id, { assigneeMembershipId: null }))],
      ['link A', () => run(B, (c) => linkAttendee(c, a.i.id, { bookingAttendeeId: b.att, method: 'exact' }))],
      [
        'link to A',
        () => run(B, (c) => linkAttendee(c, b.i.id, { bookingAttendeeId: a.att, method: 'exact' })),
      ],
      ['create', () => run(B, (c) => createInquiry(c, { contactId: a.p.id, locationId: loc(B) }))],
      ['referrer', () => run(B, (c) => createReferrer(c, { contactId: a.friend.id }))],
    ];
    for (const [name, attempt] of attempts) expect(await code(attempt()), name).toBe('not_found');
    // A is unchanged
    expect(await get(A, a.i.id)).toMatchObject({ referrerId: a.r.id, stageId: await stage(A, 'contacted') });
  });

  it('a write for another tenant is refused by the policy; composite keys refuse cross-tenant pointers', async () => {
    const pa = await person(A, 'Key Lead A');
    const ia = await inquiry(A, pa.id);
    const attA = await visit(A, pa.id, clock.now(), false);
    const coA = await run(A, (c) => createCompany(c as ContactCtx, { name: 'Key Company A' }));
    const pb = await person(B, 'Key Lead B');
    const ib = await inquiry(B, pb.id);
    const now = clock.now();
    const stageB = await stage(B, 'new');
    // row-level security: B names A as the tenant
    await expect(
      q(
        B,
        sql`insert into inquiry.inquiry (tenant_id, contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at, version, created_at, updated_at)
            values (${A.tenantId}, ${pa.id}, ${loc(A)}, ${await stage(A, 'new')}, 'open', 'new', ${now}, 1, ${now}, ${now})`,
      ),
    ).rejects.toThrow(/row-level security/);
    // foreign keys: B's row pointing at A's Contact, Location, attendee and Company
    const fk = /foreign key/;
    await expect(
      q(
        B,
        sql`insert into inquiry.inquiry (contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at, version, created_at, updated_at)
            values (${pa.id}, ${loc(B)}, ${stageB}, 'open', 'new', ${now}, 1, ${now}, ${now})`,
      ),
    ).rejects.toThrow(fk);
    await expect(
      q(
        B,
        sql`insert into inquiry.inquiry (contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at, version, created_at, updated_at)
            values (${pb.id}, ${loc(A)}, ${stageB}, 'open', 'new', ${now}, 1, ${now}, ${now})`,
      ),
    ).rejects.toThrow(fk);
    await expect(
      q(
        B,
        sql`insert into inquiry.attendee_link (inquiry_id, booking_attendee_id, method, linked_at)
            values (${ib.id}, ${attA}, 'exact', ${now})`,
      ),
    ).rejects.toThrow(fk);
    await expect(
      q(
        B,
        sql`insert into inquiry.first_touch (inquiry_id, provenance, source_category, organic, captured_at)
            values (${ia.id}, 'captured', 'phone', false, ${now})`,
      ),
    ).rejects.toThrow(fk);
    await expect(
      q(
        B,
        sql`insert into inquiry.referrer (company_id, status, version, created_at) values (${coA.id}, 'active', 1, ${now})`,
      ),
    ).rejects.toThrow(fk);
    expect((await get(A, ia.id))?.version).toBe(1);
  });

  it('a merge and an erasure in tenant A touch nothing in tenant B', async () => {
    const pb = await person(B, 'Untouched Lead B');
    const ib = await inquiry(B, pb.id, { identifiers: { ctwaClid: 'ARAkUntouchedB01' } });
    const bBefore = await q(B, sql`select row_to_json(x)::text as j from inquiry.inquiry x order by id`);
    const dup = await person(A, 'Cross Merge Dup');
    const keep = await person(A, 'Cross Merge Keep');
    await inquiry(A, dup.id);
    const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
    await run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }));
    await run(A, (c) =>
      eraseContact(c as ContactCtx, keep.id, { keys, grants: ALL, hooks: [inquiryErasureHook] }),
    );
    await drainD();
    expect(await q(B, sql`select row_to_json(x)::text as j from inquiry.inquiry x order by id`)).toEqual(
      bBefore,
    );
    expect(
      await q(B, sql`select ctwa_clid from inquiry.first_touch_identifier where inquiry_id = ${ib.id}`),
    ).toEqual([{ ctwa_clid: 'ARAkUntouchedB01' }]);
  });
});

describe('concurrency (5 rounds each; each fails if its lock is removed)', () => {
  it('creating an Inquiry while its Contact is erased never leaves identifiers behind', async () => {
    for (let round = 0; round < 5; round++) {
      const victim = await person(A, `Race Erase Victim ${round}`);
      const [created, erased] = await Promise.all([
        code(inquiry(A, victim.id, { identifiers: { ctwaClid: `ARAkRaceErase${round}` } })),
        code(
          run(A, (c) =>
            eraseContact(c as ContactCtx, victim.id, { keys, grants: ALL, hooks: [inquiryErasureHook] }),
          ),
        ),
      ]);
      expect(erased).toBe('ok');
      expect(['ok', 'record_erased', 'not_found']).toContain(created);
      const left = await q(
        A,
        sql`select fi.inquiry_id from inquiry.first_touch_identifier fi
            join inquiry.inquiry i on i.tenant_id = fi.tenant_id and i.id = fi.inquiry_id
            where i.contact_id = ${victim.id}`,
      );
      expect(left, `round ${round}`).toEqual([]);
    }
  });

  it('a Referrer change racing a merge never leaves a credit on a retired Referrer', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await person(A, `Race Ref Dup ${round}`);
      const keep = await person(A, `Race Ref Keep ${round}`);
      const lead = await person(A, `Race Ref Lead ${round}`);
      const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
      const rKeep = await run(A, (c) => createReferrer(c, { contactId: keep.id }));
      const i = await inquiry(A, lead.id);
      const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
      const [set, merged] = await Promise.all([
        code(run(A, (c) => setReferrer(c, i.id, { referrerId: rDup.id }))),
        code(run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }))),
      ]);
      expect(merged).toBe('ok');
      expect(['ok', 'referrer_retired', 'record_merged']).toContain(set);
      const now = await get(A, i.id);
      // either the credit came first and the merge moved it, or it was refused after the merge
      expect([null, rKeep.id], `round ${round}`).toContain(now?.referrerId ?? null);
      if (set === 'ok') expect(now?.referrerId).toBe(rKeep.id);
      const onRetired = await q(
        A,
        sql`select i.id from inquiry.inquiry i join inquiry.referrer r on r.tenant_id = i.tenant_id and r.id = i.referrer_id
            where r.status = 'retired'`,
      );
      expect(onRetired, `round ${round}`).toEqual([]);
    }
  });

  it('a Referrer set racing a merge never leaves a self-referral (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const dup = await person(A, `Race Self Dup ${round}`);
      const keep = await person(A, `Race Self Keep ${round}`);
      const rDup = await run(A, (c) => createReferrer(c, { contactId: dup.id }));
      const own = await inquiry(A, keep.id);
      const p = await run(A, (c) => proposeMerge(c as ContactCtx, { loserId: dup.id, survivorId: keep.id }));
      const [set, merged] = await Promise.all([
        code(run(A, (c) => setReferrer(c, own.id, { referrerId: rDup.id }))),
        code(run(A, (c) => confirmMerge(c as ContactCtx, p.id, { movers: [inquiryMergeMover] }))),
      ]);
      expect(merged).toBe('ok');
      // after the merge, rDup belongs to the survivor: the set is refused as self-referral or cleared by the mover
      expect(['ok', 'referrer_is_self', 'referrer_retired', 'record_merged']).toContain(set);
      expect(await selfReferrals(A, [own.id]), `round ${round}`).toEqual([]);
      expect((await get(A, own.id))?.referrerId ?? null, `round ${round}`).toBeNull();
    }
  });

  it('two stage moves with the same expected version: exactly one wins', async () => {
    const [contacted, booked] = [await stage(A, 'contacted'), await stage(A, 'booked')];
    for (let round = 0; round < 5; round++) {
      const p = await person(A, `Race Stage ${round}`);
      const i = await inquiry(A, p.id);
      const results = await Promise.all([
        code(run(A, (c) => moveStage(c, i.id, { stageId: contacted, expectedVersion: 1 }))),
        code(run(A, (c) => moveStage(c, i.id, { stageId: booked, expectedVersion: 1 }))),
      ]);
      expect(results.sort(), `round ${round}`).toEqual(['ok', 'stale']);
      expect((await get(A, i.id))?.version).toBe(2);
      expect(await q(A, sql`select 1 from inquiry.stage_change where inquiry_id = ${i.id}`)).toHaveLength(1);
    }
  });

  it('linking the same attendee twice at once gives one link (same Inquiry: one change; two Inquiries: one refused)', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await person(A, `Race Link ${round}`);
      const i1 = await inquiry(A, p.id);
      const i2 = await inquiry(A, p.id);
      const att = await visit(A, p.id, clock.now(), false);
      const same = await Promise.all([
        run(A, (c) => linkAttendee(c, i1.id, { bookingAttendeeId: att, method: 'exact' })),
        run(A, (c) => linkAttendee(c, i1.id, { bookingAttendeeId: att, method: 'exact' })),
      ]);
      expect(same.map((s) => s.changed).sort(), `round ${round}`).toEqual([false, true]);
      const att2 = await visit(A, p.id, clock.now(), false);
      const two = await Promise.all([
        code(run(A, (c) => linkAttendee(c, i1.id, { bookingAttendeeId: att2, method: 'exact' }))),
        code(run(A, (c) => linkAttendee(c, i2.id, { bookingAttendeeId: att2, method: 'exact' }))),
      ]);
      expect(two.sort(), `round ${round}`).toEqual(['attendee_already_linked', 'ok']);
      const links = await q(
        A,
        sql`select 1 from inquiry.attendee_link where booking_attendee_id in (${att}, ${att2})`,
      );
      expect(links).toHaveLength(2);
      const linkedEvents = await q(
        A,
        sql`select 1 from platform.business_event where type = 'inquiry.linked' and entity_id in (${i1.id}, ${i2.id})`,
      );
      expect(linkedEvents, `round ${round}`).toHaveLength(2);
    }
  });
});
