// GET /v1/reports/referrals and POST /v1/reports/referrals/{month}/close (M7-04; PADR-052): counts per referrer and
// month (new and existing, no money), the viewer's Location scope, "data as of", the monthly lock with its +1 / -1
// adjustment lines, the close permission, idempotency, a concurrent double close, and tenant isolation. Real
// PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, createReferrer, type InquiryCtx, setReferrer } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { REFERRAL_COUNTS, referralCountsImpl } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
let r1: string; // a referrer
const clock = new TestClock('2026-11-20T09:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const JUNE = '2026-06-01';
const JULY = '2026-07-01';
const RECOMPUTED_AT = new Date('2026-11-19T06:00:00Z');

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const people: Record<string, string> = {};
let seq = 0;
async function member(
  tenantId: string,
  label: string,
  tenantWide: string[],
  atLocation?: { id: string; perms: string[] },
) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (atLocation)
    await grantPermissions(
      t.db,
      tenantId,
      { kind: 'membership', id: m.membershipId },
      atLocation.perms,
      atLocation.id,
    );
  people[label] = await makeSession(t.db, tenantId, m.membershipId, api.clock.now(), tenantWide);
}

/** The Inquiry module's context at a past time (the Inquiry's month is the month it was created in). */
const ctx = (tx: TenantTx, at: Date): InquiryCtx =>
  ({
    tx,
    clock: new TestClock(at),
    registry,
    bus,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

async function inquiryIn(
  tenantId: string,
  locationId: string,
  month: string,
  o: { kind: 'new' | 'existing'; referrerId?: string },
): Promise<string> {
  const at = new Date(`${month.slice(0, 7)}-05T08:00:00Z`);
  return t.db.withTenant(tenantId, async (tx) => {
    const p = await createContact(ctx(tx, at) as ContactCtx, {
      name: `Referral Person ${++seq}`,
      locationId,
    });
    const i = await createInquiry(ctx(tx, at), { contactId: p.id, locationId, patientKind: o.kind });
    if (o.referrerId) await setReferrer(ctx(tx, at), i.id, { referrerId: o.referrerId });
    return i.id;
  });
}

/** What the recompute does for every key the views support: store the numbers, then settle a closed month. */
async function recomputeAll(tenantId: string, asOf = RECOMPUTED_AT): Promise<void> {
  await t.db.withTenant(tenantId, async (tx) => {
    for (const key of await referralCountsImpl.allKeys(tx)) {
      const values = await referralCountsImpl.compute(tx, key);
      await sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
        values (${REFERRAL_COUNTS.name}, ${REFERRAL_COUNTS.definitionVersion}, ${key.period}::date, ${key.locationId},
                ${key.dimension}, ${JSON.stringify(values)}::jsonb, ${asOf})
        on conflict (tenant_id, kind, definition_version, period, location_id, dimension)
        do update set "values" = excluded."values", data_as_of = excluded.data_as_of`.execute(tx.db);
      await referralCountsImpl.onComputed?.(tx, key, values, asOf);
    }
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, { registry });
  A = await makeTenant(t.db, 'Referral A', 'AE');
  B = await makeTenant(t.db, 'Referral B', 'IN');
  loc1 = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  r1 = await t.db.withTenant(A.tenantId, async (tx) => {
    const p = await createContact(ctx(tx, new Date('2026-05-01T08:00:00Z')) as ContactCtx, {
      name: 'Referrer Person',
      locationId: loc1,
    });
    return (await createReferrer(ctx(tx, new Date('2026-05-01T08:00:00Z')), { contactId: p.id })).id;
  });
  // June: three with the referrer (two new and one existing at loc1, one new at loc2) and one without (loc1)
  await inquiryIn(A.tenantId, loc1, JUNE, { kind: 'new', referrerId: r1 });
  await inquiryIn(A.tenantId, loc1, JUNE, { kind: 'new', referrerId: r1 });
  await inquiryIn(A.tenantId, loc1, JUNE, { kind: 'existing', referrerId: r1 });
  await inquiryIn(A.tenantId, loc2, JUNE, { kind: 'new', referrerId: r1 });
  await inquiryIn(A.tenantId, loc1, JUNE, { kind: 'new' });
  await recomputeAll(A.tenantId);
  await inquiryIn(B.tenantId, B.locationIds[0] as string, JUNE, { kind: 'new' });
  await recomputeAll(B.tenantId);

  await member(A.tenantId, 'viewer', ['referral_report.view']);
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: ['referral_report.view'] });
  await member(A.tenantId, 'closer', ['referral_report.view', 'referral_report.close']);
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'viewer-b', ['referral_report.view', 'referral_report.close']);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const post = (who: string, path: string, key: string | null = uuidv7()) =>
  fetch(`${api.base}${path}`, {
    method: 'POST',
    ...withSession(people[who] as string, key === null ? {} : { 'idempotency-key': key }),
  });
const report = async (who: string, month: string): Promise<Json> => {
  const res = await get(who, `/v1/reports/referrals?month=${month}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text);
  validate('ReferralReport', body);
  return body;
};
const closeMonth = async (who: string, month: string, key?: string | null): Promise<Response> =>
  post(who, `/v1/reports/referrals/${month}/close`, key);
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const row = (body: Json, referrer: string | null) => body.data.find((r: Json) => r.referrer_id === referrer);
const closedMonths = async (tenantId: string): Promise<string[]> =>
  (
    await t.db.withTenant(tenantId, (tx) =>
      sql<{ month: string }>`select month::text as month from platform.referral_close order by month`.execute(
        tx.db,
      ),
    )
  ).rows.map((r) => r.month);

describe('GET /v1/reports/referrals', () => {
  it('counts per referrer, new and existing, with "data as of" and no money', async () => {
    const r = await report('viewer', JUNE);
    expect(r).toMatchObject({ month: JUNE, closed: false, data_as_of: RECOMPUTED_AT.toISOString() });
    expect(row(r, r1)).toEqual({
      referrer_id: r1,
      enquiries: { new: 3, existing: 1 },
      booked: { new: 0, existing: 0 },
      attended: { new: 0, existing: 0 },
    });
    expect(row(r, null)?.enquiries).toEqual({ new: 1, existing: 0 }); // "no referrer" is null
    expect(r.adjustments).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/revenue|amount|invoice|\bAED\b/i);
  });

  it('covers only the Locations the viewer may report on', async () => {
    const r = await report('loc2-viewer', JUNE);
    expect(r.data).toHaveLength(1);
    expect(row(r, r1)?.enquiries).toEqual({ new: 1, existing: 0 });
    expect(row(r, null)).toBeUndefined();
  });

  it("shows the oldest recompute among only the viewer's Locations", async () => {
    // loc1's rows were recomputed earlier than loc2's, in a month nobody else uses
    const early = new Date('2026-11-01T01:00:00Z');
    const late = new Date('2026-11-18T01:00:00Z');
    await inquiryIn(A.tenantId, loc1, '2026-08-01', { kind: 'new', referrerId: r1 });
    await inquiryIn(A.tenantId, loc2, '2026-08-01', { kind: 'new', referrerId: r1 });
    await t.db.withTenant(A.tenantId, async (tx) => {
      for (const key of (await referralCountsImpl.allKeys(tx)).filter((k) => k.period === '2026-08-01')) {
        const values = await referralCountsImpl.compute(tx, key);
        const asOf = key.locationId === loc1 ? early : late;
        await sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
          values (${REFERRAL_COUNTS.name}, ${REFERRAL_COUNTS.definitionVersion}, ${key.period}::date, ${key.locationId},
                  ${key.dimension}, ${JSON.stringify(values)}::jsonb, ${asOf})`.execute(tx.db);
      }
    });
    expect((await report('viewer', '2026-08-01')).data_as_of).toBe(early.toISOString());
    expect((await report('loc2-viewer', '2026-08-01')).data_as_of).toBe(late.toISOString());
  });

  it('says null and nothing else for a month with no data', async () => {
    const r = await report('viewer', '2026-02-01');
    expect(r).toEqual({ month: '2026-02-01', closed: false, data_as_of: null, data: [], adjustments: [] });
  });

  it('needs referral_report.view and a first-of-month date', async () => {
    await problem(await get('nobody', `/v1/reports/referrals?month=${JUNE}`), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/referrals?month=${JUNE}`)).status).toBe(401);
    for (const m of ['2026-06-15', '2026-13-01', 'junk', '']) {
      await problem(await get('viewer', `/v1/reports/referrals?month=${m}`), 'bad_request');
    }
  });

  it("never shows another tenant's counts, in either direction", async () => {
    const b = await report('viewer-b', JUNE);
    expect(b.data).toHaveLength(1);
    expect(row(b, null)?.enquiries).toEqual({ new: 1, existing: 0 });
    expect(JSON.stringify(b)).not.toContain(r1);
  });
});

describe('POST /v1/reports/referrals/{month}/close', () => {
  it('needs referral_report.close and writes nothing without it', async () => {
    await problem(await closeMonth('viewer', JUNE), 'forbidden');
    await problem(await closeMonth('nobody', JUNE), 'forbidden');
    expect(await closedMonths(A.tenantId)).toEqual([]);
    expect((await closeMonth('closer', JUNE, null)).status).toBeGreaterThanOrEqual(400); // no Idempotency-Key
    expect(await closedMonths(A.tenantId)).toEqual([]);
  });

  it('a close right held for one Location only cannot freeze the others', async () => {
    await member(A.tenantId, 'close-at-loc2', [], {
      id: loc2,
      perms: ['referral_report.view', 'referral_report.close'],
    });
    await problem(await closeMonth('close-at-loc2', '2026-04-01'), 'forbidden');
    expect(await closedMonths(A.tenantId)).toEqual([]);
  });

  it('closes only a finished month, in the first-of-month form', async () => {
    for (const m of ['2026-11-01', '2026-12-01', '2027-01-01', '2026-06-15', '2026-13-01', 'junk']) {
      await problem(await closeMonth('closer', m), 'bad_request');
    }
    expect(await closedMonths(A.tenantId)).toEqual([]);
  });

  it('closes once, records one audit row, answers closed:false on a repeat, and replays the first answer', async () => {
    const key = uuidv7();
    const first = await closeMonth('closer', JUNE, key);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    validate('ReferralMonthClosed', firstBody);
    expect(firstBody).toEqual({ month: JUNE, closed: true });
    expect(await closedMonths(A.tenantId)).toEqual([JUNE]);
    // the same key again: the stored answer, nothing run
    const replay = await closeMonth('closer', JUNE, key);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual({ month: JUNE, closed: true });
    // a new key: the month is already closed, nothing changes
    expect(await (await closeMonth('closer', JUNE)).json()).toEqual({ month: JUNE, closed: false });
    const audits = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{
        data: Json;
      }>`select data from platform.audit_log where action = 'referral_report.closed'`.execute(tx.db),
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.data).toEqual({ month: JUNE });
    expect((await report('viewer', JUNE)).closed).toBe(true);
    // the frozen month is filtered by the viewer's Locations too: the second Location's viewer sees its own count only
    const scoped = await report('loc2-viewer', JUNE);
    expect(scoped.closed).toBe(true);
    expect(scoped.data).toHaveLength(1);
    expect(row(scoped, r1)?.enquiries).toEqual({ new: 1, existing: 0 });
  });

  it('a closed month keeps its numbers; a late change becomes a +1 line in the next open month', async () => {
    const before = await report('viewer', JUNE);
    const late = await inquiryIn(A.tenantId, loc1, JUNE, { kind: 'new', referrerId: r1 });
    await recomputeAll(A.tenantId, new Date('2026-11-20T10:00:00Z'));
    const after = await report('viewer', JUNE);
    expect(after.data).toEqual(before.data); // frozen
    expect(after.data_as_of).toBe(before.data_as_of); // the moment it was closed, not a recompute
    const next = await report('viewer', JULY);
    expect(next.closed).toBe(false);
    expect(next.adjustments).toEqual([
      {
        source_month: JUNE,
        referrer_id: r1,
        step: 'enquiries',
        patient_kind: 'new',
        delta: 1,
      },
    ]);
    expect(JSON.stringify(next)).not.toContain(late); // no patient id in the report
    // the viewer of the second Location only does not see the first Location's line
    expect((await report('loc2-viewer', JULY)).adjustments).toEqual([]);
  });

  it('a concurrent double close has exactly one winner', async () => {
    for (const month of ['2026-01-01', '2026-02-01', '2026-03-01']) {
      const answers = await Promise.all([closeMonth('closer', month), closeMonth('closer', month)]);
      const bodies = await Promise.all(answers.map((a) => a.json()));
      expect(answers.map((a) => a.status)).toEqual([200, 200]);
      expect(bodies.map((b) => b.closed).sort()).toEqual([false, true]);
    }
    expect(await closedMonths(A.tenantId)).toEqual(['2026-01-01', '2026-02-01', '2026-03-01', JUNE]);
    // (April is closed in the next test)
  });

  it('two requests with the same Idempotency-Key: one runs, the other waits or is told to retry, never two closes', async () => {
    const key = uuidv7();
    const answers = await Promise.all([
      closeMonth('closer', '2026-04-01', key),
      closeMonth('closer', '2026-04-01', key),
    ]);
    const statuses = answers.map((a) => a.status).sort();
    expect([
      [200, 200],
      [200, 409],
    ]).toContainEqual(statuses);
    expect(await closedMonths(A.tenantId)).toContain('2026-04-01');
    const audits = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.audit_log
        where action = 'referral_report.closed' and data->>'month' = '2026-04-01'`.execute(tx.db),
    );
    expect(audits.rows[0]?.n).toBe(1);
  });

  it("another tenant's close is its own: it never closes this tenant's month, and sees no closed month of this one", async () => {
    expect(await (await closeMonth('viewer-b', JUNE)).json()).toEqual({ month: JUNE, closed: true });
    expect(await closedMonths(B.tenantId)).toEqual([JUNE]);
    // A's June is still frozen with A's own numbers, and each tenant's table holds only its own month
    expect(await closedMonths(A.tenantId)).toContain(JUNE);
    expect(await closedMonths(B.tenantId)).toEqual([JUNE]);
    expect(row(await report('viewer', JUNE), r1)?.enquiries).toEqual({ new: 3, existing: 1 });
    const b = await report('viewer-b', JUNE);
    expect(b.adjustments).toEqual([]);
    expect(JSON.stringify(b)).not.toContain(r1);
  });
});
