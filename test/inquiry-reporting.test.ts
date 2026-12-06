// Inquiry as a reporting source (M1-11a; PADR-052, 034, 018): the real Inquiry joins the published read view
// `platform.rv_funnel_inquiry` (old columns unchanged and in order, new ones appended) and the new
// `platform.rv_inquiry_attendee`; stage moves reach the stored outcome and the `inquiry_outcome` rollup, which a
// full rebuild reproduces; a retired or re-categorised stage never changes a past outcome; a Referrer change or a
// Location change recomputes the OLD rollup keys too (markDirtyFor), and in a closed referral month becomes -1/+1
// adjustment lines; referrer credit and first-touch source are separate facts; A6 criterion 8 still holds with the
// new events, kind and view; another tenant sees none of it. Synthetic data only.
//
// One forward-only clock: the tests run in file order and each uses its own months (Jan, Mar, Apr, May-Jun, Jul, Aug).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  createInquiry,
  createReferrer,
  ensureInquirySetup,
  type InquiryCtx,
  linkAttendee,
  moveStage,
  setReferrer,
  updateInquiry,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import {
  closeReferralMonth,
  createReporting,
  createReportingRegistry,
  IGNORED_EVENTS,
  PUBLISHED_VIEWS,
  REPORTING_POOL,
  type Reporting,
  readInquiryOutcomes,
  readReferralReport,
  reportingImpls,
  SOURCE_EVENTS,
} from '../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Actor = { kind: 'membership'; id: string };

const clock = new TestClock('2026-01-05T08:00:00Z');
const catalogue = platformPermissions();
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const bus = new EventBus(registry, clock);
const rollups = createReportingRegistry();
const ALL = ['reports.view', 'revenue.view', 'referral_report.view', 'referral_report.close'];
const NEW_EVENTS = ['inquiry.stage_changed', 'inquiry.referrer_changed'];

let t: TestDb;
let reporting: Reporting;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  reporting = createReporting({ clock, registry, bus, rollups, impls: reportingImpls });
});
afterAll(async () => t?.dispose());

// ---- helpers ----------------------------------------------------------------------------------------------------------

interface World {
  tenant: Tenant;
  location: string;
  admin: Actor;
}

async function world(name: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Inq Rep ${name}`);
  const admin: Actor = { kind: 'membership', id: tenant.adminMembershipId as string };
  await grantPermissions(t.db, tenant.tenantId, admin, ALL);
  const w = { tenant, location: tenant.locationIds[0] as string, admin };
  await run(w, (c) => ensureInquirySetup(c));
  return w;
}

const inTenant = <R>(w: World, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(w.tenant.tenantId, fn);
const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(w: World, fn: (c: InquiryCtx) => Promise<R>) => inTenant(w, (tx) => fn(ctx(tx)));
const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  inTenant(w, async (tx) => (await query.execute(tx.db)).rows as R[]);
const accessFor = (tx: TenantTx, actor: Actor) => createAccess({ tx, catalogue, actor, clock });
const at = (iso: string) => clock.set(iso);

const person = (w: World, name: string) =>
  run(w, (c) => createContact(c as ContactCtx, { name, locationId: w.location }));
const stage = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.stage where key = ${key}`))[0]?.id as string;
const reason = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.lost_reason where key = ${key}`))[0]?.id as string;
async function newInquiry(w: World, name: string, extra: Record<string, unknown> = {}) {
  const p = await person(w, name);
  return run(w, (c) => createInquiry(c, { contactId: p.id, locationId: w.location, ...extra }));
}
async function referrer(w: World, name: string): Promise<string> {
  const p = await person(w, name);
  return (await run(w, (c) => createReferrer(c, { contactId: p.id }))).id;
}
/** A visit of the Contact (booked, or attended at the same time). */
async function visit(w: World, contactId: string, when: Date, attended: boolean, locationId = w.location) {
  return inTenant(w, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${++seq}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: locationId,
        service_id: svc.id,
        starts_at: when,
        ends_at: new Date(when.getTime() + 30 * 60_000),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: when,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const a = await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: attended ? 'attended' : 'booked',
        attended_at: attended ? when : null,
        overbook_reason: null,
        updated_at: when,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return a.id;
  });
}

const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'inq-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'inq-d' });
async function drainPool(p: () => WorkerPool): Promise<number> {
  let n = 0;
  for (let i = 0; i < 2000; i++) {
    const got = await p().runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('queue did not drain');
}
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const n = (await drainPool(poolB)) + (await drainPool(poolD));
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}

type Outcome = {
  total: number;
  open: number;
  won: number;
  lost: number;
  lostBy: { explicit: number; inactivity: number; automation: number };
  ruleVersions: number[];
};
const rollupRows = (w: World, kind: string) =>
  q<{ period: string; location_id: string; dimension: string; values: Record<string, unknown> }>(
    w,
    sql`select period::text as period, location_id, dimension, "values" from platform.rollup
        where kind = ${kind} order by period, location_id, dimension`,
  );
const stored = async (w: World, kind: string, period: string, locationId: string, dimension = '') =>
  (await rollupRows(w, kind)).find(
    (r) => r.period === period && r.location_id === locationId && r.dimension === dimension,
  )?.values;
const viewRow = async (w: World, inquiryId: string) =>
  (
    await q<Record<string, unknown>>(
      w,
      sql`select inquiry_id, referrer_id, patient_kind, location_id, inquiry_location_id, contact_id, outcome, stage_id,
                 created_month::text as created_month, booked_month::text as booked_month,
                 attended_month::text as attended_month, closed_month::text as closed_month, outcome_reason,
                 outcome_rule_version, source_category, attribution_provenance
          from platform.rv_funnel_inquiry where inquiry_id = ${inquiryId}`,
    )
  )[0];
const events = (w: World, entityId: string) =>
  q<{ type: string }>(
    w,
    sql`select type from platform.business_event where entity_id = ${entityId} order by created_at, id`,
  );

// ---- A6 criterion 8 with the new events, kind and view ----------------------------------------------------------------

describe('A6.8 still holds: new events are mapped or ignored, inquiry_outcome is registered, the views compile', () => {
  it('the new events are source events, and every source event is declared by a kind or ignored (never both)', () => {
    for (const e of NEW_EVENTS) expect(SOURCE_EVENTS as readonly string[]).toContain(e);
    const declared = new Set(rollups.list().flatMap((k) => k.dirtyingEvents));
    const ignored = new Set<string>(IGNORED_EVENTS);
    for (const e of SOURCE_EVENTS)
      expect(declared.has(e) || ignored.has(e), `${e} is neither mapped nor ignored`).toBe(true);
    for (const e of ignored) expect(declared.has(e), `${e} is both ignored and declared`).toBe(false);
  });

  it('inquiry_outcome v1 is registered in pool d, dirtied by created, stage_changed and linked, with an implementation', () => {
    const k = rollups.get('inquiry_outcome');
    expect(k).toMatchObject({ definitionVersion: 1, pool: 'd', dimensions: [] });
    expect([...k.dirtyingEvents].sort()).toEqual(
      expect.arrayContaining(['inquiry.created', 'inquiry.linked', 'inquiry.stage_changed']),
    );
    expect(reportingImpls.map((i) => i.kind.name)).toContain('inquiry_outcome');
    expect(rollups.affectedBy('inquiry.stage_changed').map((x) => x.name)).toContain('inquiry_outcome');
  });

  it('every published view compiles for the application role, including rv_inquiry_attendee', async () => {
    expect(PUBLISHED_VIEWS as readonly string[]).toEqual(
      expect.arrayContaining([
        'platform.rv_funnel_inquiry',
        'platform.rv_invoice_visit',
        'platform.rv_inquiry_attendee',
      ]),
    );
    const w = await world('views');
    for (const v of PUBLISHED_VIEWS) {
      const r = await inTenant(w, (tx) => sql`select * from ${sql.table(v)} limit 0`.execute(tx.db));
      expect(r.rows).toEqual([]);
    }
  });

  it('rv_funnel_inquiry keeps its first 10 columns in order and appends the new ones; rv_inquiry_attendee has its 3', async () => {
    const w = await world('columns');
    const cols = async (view: string) =>
      (
        await q<{ column_name: string }>(
          w,
          sql`select column_name from information_schema.columns
              where table_schema = 'platform' and table_name = ${view} order by ordinal_position`,
        )
      ).map((c) => c.column_name);
    expect(await cols('rv_funnel_inquiry')).toEqual([
      'tenant_id',
      'inquiry_id',
      'referrer_id',
      'patient_kind',
      'location_id',
      'created_month',
      'first_booked_at',
      'booked_month',
      'first_attended_at',
      'attended_month',
      'inquiry_location_id',
      'contact_id',
      'outcome',
      'stage_id',
      'closed_at',
      'closed_month',
      'outcome_reason',
      'outcome_rule_version',
      'source_category',
      'attribution_provenance',
      // appended in migration 000044 (M7-15)
      'lost_reason_key',
      'outcome_workflow_id',
      'outcome_workflow_version',
    ]);
    expect(await cols('rv_inquiry_attendee')).toEqual([
      'tenant_id',
      'inquiry_id',
      'booking_attendee_id',
      // appended in migration 000046 (M7-16): a revenue figure resting on an auto-matched link is weaker
      // evidence than one resting on an exact link, and a report could not tell the difference before
      'method',
      'linked_at',
    ]);
    expect(await cols('rv_contact_invoice')).toEqual([
      'tenant_id',
      'invoice_id',
      'amount_minor',
      'currency',
      'booking_id',
      'location_id',
      'visit_at',
      'visit_month',
      'attendee_count',
      'link_method',
      'contact_id',
      'booking_attendee_id',
    ]);
  });

  it('every event a kind declares yields rollup keys for a real Inquiry (inquiry_outcome included)', async () => {
    at('2026-01-06T08:00:00Z');
    const w = await world('keys');
    const i = await newInquiry(w, 'Keys Lead Ombrel');
    const att = await visit(w, i.contactId, new Date('2026-01-08T08:00:00Z'), true);
    await run(w, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }));
    const contacted = await stage(w, 'contacted');
    await run(w, (c) => moveStage(c, i.id, { stageId: contacted }));
    const keysRef = await referrer(w, 'Keys Referrer');
    await run(w, (c) => setReferrer(c, i.id, { referrerId: keysRef }));
    // M7-16's revenue_source and contact_ltv only have a cell where there is money: an attended visit nobody
    // billed has no revenue to move, so the fixture bills this one
    await inTenant(w, async ({ db }) => {
      const b = await db
        .selectFrom('platform.booking_attendee')
        .select('booking_id')
        .where('id', '=', att)
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.invoice')
        .values({
          external_ref: `INV-KEYS-${++seq}`,
          amount_minor: 15_000,
          currency: 'AED',
          issued_at: new Date('2026-01-08T08:00:00Z'),
          booking_id: b.booking_id,
        })
        .execute();
    });
    const entity: Record<string, { entityType: string; entityId: string }> = {
      'inquiry.created': { entityType: 'inquiry', entityId: i.id },
      'inquiry.linked': { entityType: 'inquiry', entityId: i.id },
      'inquiry.stage_changed': { entityType: 'inquiry', entityId: i.id },
      'inquiry.referrer_changed': { entityType: 'inquiry', entityId: i.id },
      'attendance.changed': { entityType: 'booking_attendee', entityId: att },
    };
    for (const impl of reportingImpls)
      for (const type of impl.kind.dirtyingEvents) {
        const target = entity[type];
        if (!target) continue; // booking and invoice events are covered by A6 itself
        const found = await inTenant(w, (tx) => impl.keysFor(tx, { type, ...target }));
        // an open lead has no cell of the lost kind (a lead is lost, or it has none): A6.12 covers that kind on real commands
        if (impl.kind.name === 'inquiry_lost') continue;
        expect(found.length, `${impl.kind.name} / ${type}`).toBeGreaterThan(0);
      }
    // the attendee resolves to the real Inquiry through rv_inquiry_attendee
    expect(
      await q(w, sql`select inquiry_id from platform.rv_inquiry_attendee where booking_attendee_id = ${att}`),
    ).toEqual([{ inquiry_id: i.id }]);
  });

  it('the stub branch is gone (M1-11b): the view keeps its first 20 columns in order and shows only module Inquiries', async () => {
    const w = await world('stub');
    const cols = (
      await q<{ column_name: string }>(
        w,
        sql`select column_name from information_schema.columns
            where table_schema = 'platform' and table_name = 'rv_funnel_inquiry' order by ordinal_position`,
      )
    ).map((c) => c.column_name);
    expect(cols).toHaveLength(23); // 20 + the three appended by 000044
    expect(cols.slice(0, 2)).toEqual(['tenant_id', 'inquiry_id']);
    expect(cols[19]).toBe('attribution_provenance');
    const i = await newInquiry(w, 'Switch Lead Corvane');
    // a row left in the old stub table (written directly; it stays until the contract release) is not in the view
    const stub = await q<{ id: string }>(
      w,
      sql`insert into platform.inquiry (location_id, patient_kind, created_at)
          values (${w.location}, 'new', ${clock.now()}) returning id`,
    );
    const rows = await q<{ inquiry_id: string; stage_id: string | null }>(
      w,
      sql`select inquiry_id, stage_id from platform.rv_funnel_inquiry order by inquiry_id`,
    );
    expect(rows.map((r) => r.inquiry_id)).toEqual([i.id]);
    expect(rows.map((r) => r.inquiry_id)).not.toContain(stub[0]?.id);
    expect(rows.every((r) => r.stage_id !== null)).toBe(true); // every row has a stage: a module Inquiry
    expect(await viewRow(w, i.id)).toMatchObject({
      inquiry_id: i.id,
      outcome: 'open',
      inquiry_location_id: w.location,
      contact_id: i.contactId,
      source_category: 'unknown',
    });
  });
});

// ---- 1. stage moves reach the reports --------------------------------------------------------------------------------

describe('stage moves reach the view, the inquiry_outcome rollup and readInquiryOutcomes', () => {
  it('new -> won -> reopened -> lost: stored outcome, closed month and reason move; a rebuild gives the same numbers; a re-categorised or retired stage changes no past outcome', async () => {
    at('2026-01-10T08:00:00Z');
    const w = await world('outcome');
    const x = await newInquiry(w, 'Outcome Lead Trevane');
    await newInquiry(w, 'Outcome Lead Open'); // stays open
    const winner = await newInquiry(w, 'Outcome Lead Winner');
    // 21:00 UTC on 31 January is 1 February in Dubai: counts in February (the Location's own time zone)
    at('2026-01-31T21:00:00Z');
    const lateJan = await newInquiry(w, 'Outcome Lead Boundary');
    expect((await viewRow(w, lateJan.id))?.created_month).toBe('2026-02-01');

    at('2026-02-02T08:00:00Z');
    const won = await stage(w, 'won');
    await run(w, (c) => moveStage(c, x.id, { stageId: won }));
    await run(w, (c) => moveStage(c, winner.id, { stageId: won }));
    expect(await viewRow(w, x.id)).toMatchObject({
      outcome: 'won',
      closed_month: '2026-02-01',
      outcome_reason: 'explicit',
      created_month: '2026-01-01',
      contact_id: x.contactId,
      inquiry_location_id: w.location,
      source_category: 'unknown',
      attribution_provenance: 'captured',
    });
    at('2026-02-03T08:00:00Z');
    const contacted = await stage(w, 'contacted');
    await run(w, (c) => moveStage(c, x.id, { stageId: contacted }));
    expect(await viewRow(w, x.id)).toMatchObject({
      outcome: 'open',
      closed_month: null,
      outcome_reason: null,
    });
    at('2026-02-05T08:00:00Z');
    const lostStage = await stage(w, 'lost');
    const elsewhere = await reason(w, 'went_elsewhere');
    await run(w, (c) => moveStage(c, x.id, { stageId: lostStage, lostReasonId: elsewhere }));
    expect(await viewRow(w, x.id)).toMatchObject({
      outcome: 'lost',
      closed_month: '2026-02-01',
      outcome_reason: 'explicit',
      stage_id: lostStage,
    });
    // positive control: the events really were emitted (or the rollup numbers below would prove nothing)
    expect((await events(w, x.id)).map((e) => e.type)).toEqual([
      'inquiry.created',
      'inquiry.stage_changed',
      'inquiry.stage_changed',
      'inquiry.stage_changed',
    ]);

    await drain();
    const january: Outcome = {
      total: 3,
      open: 1,
      won: 1,
      lost: 1,
      lostBy: { explicit: 1, inactivity: 0, automation: 0 },
      ruleVersions: [],
    };
    expect(await stored(w, 'inquiry_outcome', '2026-01-01', w.location)).toEqual(january);
    expect(await stored(w, 'inquiry_outcome', '2026-02-01', w.location)).toMatchObject({ total: 1, open: 1 });
    const report = await inTenant(w, (tx) =>
      readInquiryOutcomes(tx, accessFor(tx, w.admin), { month: '2026-01-01' }),
    );
    expect(JSON.stringify(report)).toContain(w.location);
    expect((report as { rows: (Outcome & { locationId: string })[] }).rows).toEqual([
      expect.objectContaining({ locationId: w.location, ...january }),
    ]);

    // a full rebuild from state gives exactly what the events built
    const built = await rollupRows(w, 'inquiry_outcome');
    await inTenant(w, ({ db }) =>
      sql`delete from platform.rollup where kind = 'inquiry_outcome'`.execute(db),
    );
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await rollupRows(w, 'inquiry_outcome')).toEqual(built);

    // mutation case: the stage the Inquiry sits in is re-categorised behind the application's back and then retired;
    // reports read the STORED outcome, so January does not move (a report joining the stage table would show "won")
    const pg = await t.raw('postgres');
    await pg.query('update inquiry.stage set category = $1 where tenant_id = $2 and id = $3', [
      'won',
      w.tenant.tenantId,
      lostStage,
    ]);
    await q(w, sql`update inquiry.stage set retired_at = ${clock.now()} where id = ${lostStage}`);
    await inTenant(w, (tx) => reporting.enqueueRebuild(tx, 'all', uuidv7()));
    await drain();
    expect(await rollupRows(w, 'inquiry_outcome')).toEqual(built);
    expect((await viewRow(w, x.id))?.outcome).toBe('lost');
  });

  it('readInquiryOutcomes needs reports.view in the Location: a viewer without it gets nothing, a viewer of another Location gets nothing', async () => {
    at('2026-02-10T08:00:00Z');
    const w = await world('outcome-access');
    await newInquiry(w, 'Access Lead Ferrin');
    await drain();
    const nobody = await staff(w, []);
    const elsewhere = await staff(w, ['reports.view'], await secondLocation(w));
    for (const actor of [nobody, elsewhere]) {
      const r = await inTenant(w, (tx) =>
        readInquiryOutcomes(tx, accessFor(tx, actor), { month: '2026-02-01' }).catch((e: unknown) => e),
      );
      // either refused or empty, never a number from a Location the viewer may not see
      expect(JSON.stringify(r)).not.toContain(w.location);
    }
    const mine = await inTenant(w, (tx) =>
      readInquiryOutcomes(tx, accessFor(tx, w.admin), { month: '2026-02-01' }),
    );
    expect(JSON.stringify(mine)).toContain(w.location);
  });
});

async function staff(w: World, perms: string[], locationId?: string): Promise<Actor> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const id = await inTenant(w, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  const actor: Actor = { kind: 'membership', id };
  await grantPermissions(t.db, w.tenant.tenantId, actor, perms, locationId);
  return actor;
}

async function secondLocation(w: World): Promise<string> {
  return inTenant(w, async ({ db }) => {
    const l = await db
      .insertInto('platform.location')
      .values({ name: `Second ${++seq}`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return l.id;
  });
}

// ---- 2. referrer credit and first-touch source are separate ----------------------------------------------------------

describe('referrer credit and first-touch source are separate facts', () => {
  it('a referred Inquiry from an ad counts once for its Referrer and keeps its ad source; a "referral" source without a Referrer credits nobody', async () => {
    at('2026-03-04T08:00:00Z');
    const w = await world('credit');
    const ref = await referrer(w, 'Credit Referrer Halvane');
    const fromAd = await newInquiry(w, 'Credit Lead Ad', {
      sourceCategory: 'meta_ads',
      campaignId: 'cmp_31',
    });
    await run(w, (c) => setReferrer(c, fromAd.id, { referrerId: ref }));
    const saidReferral = await newInquiry(w, 'Credit Lead Said Referral', { sourceCategory: 'referral' });
    await drain();
    expect(await viewRow(w, fromAd.id)).toMatchObject({ referrer_id: ref, source_category: 'meta_ads' });
    expect(await viewRow(w, saidReferral.id)).toMatchObject({
      referrer_id: null,
      source_category: 'referral',
    });
    const march = await inTenant(w, (tx) =>
      readReferralReport(tx, accessFor(tx, w.admin), { month: '2026-03-01' }),
    );
    expect(march.byReferrer[ref]?.enquiries).toEqual({ new: 1, existing: 0 }); // not 2: never summed with the source
    expect(march.byReferrer['']?.enquiries).toEqual({ new: 1, existing: 0 });
    // the referrer change moved no attribution
    const ft = await q(
      w,
      sql`select source_category, campaign_id from inquiry.first_touch where inquiry_id = ${fromAd.id}`,
    );
    expect(ft).toEqual([{ source_category: 'meta_ads', campaign_id: 'cmp_31' }]);
  });
});

// ---- 3. a referrer change recomputes the old key ---------------------------------------------------------------------

describe('a Referrer change recomputes the OLD rollup keys (markDirtyFor)', () => {
  it('the old Referrer’s month is recomputed; a change that skips markDirtyFor leaves it stale (control)', async () => {
    at('2026-04-05T08:00:00Z');
    const w = await world('old-key');
    const r1 = await referrer(w, 'Old Key Referrer One');
    const r2 = await referrer(w, 'Old Key Referrer Two');
    const i = await newInquiry(w, 'Old Key Lead I');
    const j = await newInquiry(w, 'Old Key Lead J');
    await run(w, (c) => setReferrer(c, i.id, { referrerId: r1 }));
    await run(w, (c) => setReferrer(c, j.id, { referrerId: r1 }));
    await drain();
    const enquiries = async (ref: string) =>
      ((await stored(w, 'referral_counts', '2026-04-01', w.location, ref)) as { enquiries?: { new: number } })
        ?.enquiries?.new ?? 0;
    expect(await enquiries(r1)).toBe(2);

    // control: J moves to r2 with no markDirtyFor and no event: r1's April key is not recomputed and still counts J
    const pg = await t.raw('postgres');
    await pg.query('update inquiry.inquiry set referrer_id = $1 where tenant_id = $2 and id = $3', [
      r2,
      w.tenant.tenantId,
      j.id,
    ]);
    await drain();
    expect(await enquiries(r1)).toBe(2); // stale: this is what a missing markDirtyFor looks like

    // the command: I moves to r2; the OLD key (r1, April) is recomputed from state and now counts nobody
    at('2026-04-06T08:00:00Z');
    await run(w, (c) => setReferrer(c, i.id, { referrerId: r2 }));
    await drain();
    expect(await enquiries(r1)).toBe(0);
    expect(await enquiries(r2)).toBe(2);
  });

  it('a Referrer change in a closed month gives -1 / +1 adjustment lines in the next open month; the closed month stays', async () => {
    at('2026-05-04T08:00:00Z');
    const w = await world('closed');
    const r1 = await referrer(w, 'Closed Referrer One');
    const r2 = await referrer(w, 'Closed Referrer Two');
    const k = await newInquiry(w, 'Closed Lead K');
    await run(w, (c) => setReferrer(c, k.id, { referrerId: r1 }));
    await drain();
    at('2026-06-10T08:00:00Z');
    const asAdmin = (month: string) =>
      inTenant(w, (tx) => readReferralReport(tx, accessFor(tx, w.admin), { month }));
    expect(
      await inTenant(w, (tx) =>
        closeReferralMonth(tx, { clock }, accessFor(tx, w.admin), { month: '2026-05-01' }),
      ),
    ).toEqual({ closed: true });
    const frozen = await asAdmin('2026-05-01');
    expect(frozen.byReferrer[r1]?.enquiries).toEqual({ new: 1, existing: 0 });

    await run(w, (c) => setReferrer(c, k.id, { referrerId: r2 }));
    await drain();
    expect(await asAdmin('2026-05-01')).toEqual(frozen);
    const june = await asAdmin('2026-06-01');
    const lines = june.adjustments
      .filter((a) => a.inquiryId === k.id)
      .map((a) => [a.sourceMonth, a.referrerId, a.step, a.patientKind, a.delta]);
    expect(lines).toEqual(
      expect.arrayContaining([
        ['2026-05-01', r1, 'enquiries', 'new', -1],
        ['2026-05-01', r2, 'enquiries', 'new', 1],
      ]),
    );
    expect(lines).toHaveLength(2);
  });

  it('a Location change recomputes the old Location’s keys too', async () => {
    at('2026-07-02T08:00:00Z');
    const w = await world('move');
    const loc2 = await secondLocation(w);
    const l = await newInquiry(w, 'Moving Lead Sorvane');
    await drain();
    const count = async (locationId: string) =>
      ((await stored(w, 'funnel_activity', '2026-07-01', locationId)) as { inquiries?: number })?.inquiries ??
      0;
    expect([await count(w.location), await count(loc2)]).toEqual([1, 0]);
    expect((await stored(w, 'inquiry_outcome', '2026-07-01', w.location)) as Outcome).toMatchObject({
      total: 1,
    });
    await run(w, (c) => updateInquiry(c, l.id, { locationId: loc2 }));
    await drain();
    expect([await count(w.location), await count(loc2)]).toEqual([0, 1]);
    expect(((await stored(w, 'inquiry_outcome', '2026-07-01', w.location)) as Outcome)?.total ?? 0).toBe(0);
    expect((await stored(w, 'inquiry_outcome', '2026-07-01', loc2)) as Outcome).toMatchObject({ total: 1 });
  });
});

// ---- the attendee link feeds the funnel ------------------------------------------------------------------------------

describe('an attendee link of the real module feeds the funnel through the view', () => {
  it('booked and attended months come from inquiry.attendee_link; the funnel counts them after the drain', async () => {
    at('2026-08-03T08:00:00Z');
    const w = await world('link');
    const i = await newInquiry(w, 'Linked Lead Arvessa');
    const att = await visit(w, i.contactId, new Date('2026-08-05T08:00:00Z'), true);
    at('2026-08-05T09:00:00Z');
    await run(w, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }));
    expect(await viewRow(w, i.id)).toMatchObject({
      created_month: '2026-08-01',
      booked_month: '2026-08-01',
      attended_month: '2026-08-01',
      location_id: w.location,
    });
    await drain();
    expect(await stored(w, 'funnel_activity', '2026-08-01', w.location)).toMatchObject({
      inquiries: 1,
      booked: 1,
      attended: 1,
    });
  });
});

// ---- isolation -------------------------------------------------------------------------------------------------------

describe('isolation', () => {
  it('tenant B sees none of A’s view rows, attendee rows or inquiry_outcome rollups, and sees its own', async () => {
    at('2026-08-10T08:00:00Z');
    const A = await world('iso-a');
    const B = await world('iso-b');
    const fill = async (w: World, tag: string) => {
      const i = await newInquiry(w, `Iso Lead ${tag}`, { sourceCategory: 'website' });
      const att = await visit(w, i.contactId, clock.now(), false);
      await run(w, (c) => linkAttendee(c, i.id, { bookingAttendeeId: att, method: 'exact' }));
      const wonStage = await stage(w, 'won');
      await run(w, (c) => moveStage(c, i.id, { stageId: wonStage }));
      return i;
    };
    const ia = await fill(A, 'A');
    const ib = await fill(B, 'B');
    await drain();
    for (const view of ['platform.rv_funnel_inquiry', 'platform.rv_inquiry_attendee']) {
      const seen = await q<{ inquiry_id: string }>(B, sql`select inquiry_id from ${sql.table(view)}`);
      expect(
        seen.map((r) => r.inquiry_id),
        view,
      ).toContain(ib.id);
      expect(
        seen.map((r) => r.inquiry_id),
        view,
      ).not.toContain(ia.id);
    }
    const bRollups = await rollupRows(B, 'inquiry_outcome');
    expect(bRollups.length).toBeGreaterThan(0);
    expect(bRollups.every((r) => r.location_id === B.location)).toBe(true);
    const report = await inTenant(B, (tx) =>
      readInquiryOutcomes(tx, accessFor(tx, B.admin), { month: '2026-08-01' }),
    );
    expect(JSON.stringify(report)).toContain(B.location);
    expect(JSON.stringify(report)).not.toContain(A.location);
    // A's events dirtied nothing in B
    const bDirtyForA = await q(B, sql`select 1 from platform.rollup_dirty where location_id = ${A.location}`);
    expect(bDirtyForA).toEqual([]);
  });
});
