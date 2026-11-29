// GET /v1/reports/outcomes (M7-08; PADR-052, 038): open, won and lost by Location and the month an Inquiry was created,
// from the STORED outcome, with "data as of", pending-cell marking, the viewer's Location scope and tenant isolation.
// Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  moveStage,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { INQUIRY_OUTCOME, inquiryOutcomeImpl } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc1: string;
let loc2: string;
const clock = new TestClock('2026-11-20T09:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const JUNE = '2026-06-01';
const JULY = '2026-07-01';
const AS_OF = new Date('2026-11-19T06:00:00Z');
const AS_OF_OLD = new Date('2026-11-10T03:00:00Z'); // the first Location was recomputed earlier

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

const ctx = (tx: TenantTx, at: Date): InquiryCtx =>
  ({
    tx,
    clock: new TestClock(at),
    registry,
    bus,
    actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

const stageId = async (tx: TenantTx, key: string) =>
  (await sql<{ id: string }>`select id from inquiry.stage where key = ${key}`.execute(tx.db)).rows[0]
    ?.id as string;
const reasonId = async (tx: TenantTx, key: string) =>
  (await sql<{ id: string }>`select id from inquiry.lost_reason where key = ${key}`.execute(tx.db)).rows[0]
    ?.id as string;

/** An Inquiry created in `month`; then closed as `won`, `lost` (explicit) or left open. */
async function inquiryIn(
  tenant: Tenant,
  locationId: string,
  month: string,
  end: 'open' | 'won' | 'lost',
): Promise<void> {
  const at = new Date(`${month.slice(0, 7)}-05T08:00:00Z`);
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const p = await createContact(ctx(tx, at) as ContactCtx, {
      name: `Outcome Person ${++seq}`,
      locationId,
    });
    const i = await createInquiry(ctx(tx, at), { contactId: p.id, locationId });
    const later = new Date(`${month.slice(0, 7)}-10T08:00:00Z`);
    if (end === 'won') await moveStage(ctx(tx, later), i.id, { stageId: await stageId(tx, 'won') });
    if (end === 'lost')
      await moveStage(ctx(tx, later), i.id, {
        stageId: await stageId(tx, 'lost'),
        lostReasonId: await reasonId(tx, 'went_elsewhere'),
      });
  });
}

/** What the recompute does for every key the views support: store the numbers. */
async function recomputeAll(
  tenant: Tenant,
  asOfOf: (locationId: string) => Date = () => AS_OF,
): Promise<void> {
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    for (const key of await inquiryOutcomeImpl.allKeys(tx)) {
      const values = await inquiryOutcomeImpl.compute(tx, key);
      await sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
        values (${INQUIRY_OUTCOME.name}, ${INQUIRY_OUTCOME.definitionVersion}, ${key.period}::date, ${key.locationId},
                ${key.dimension}, ${JSON.stringify(values)}::jsonb, ${asOfOf(key.locationId)})
        on conflict (tenant_id, kind, definition_version, period, location_id, dimension)
        do update set "values" = excluded."values", data_as_of = excluded.data_as_of`.execute(tx.db);
    }
  });
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, { registry });
  A = await makeTenant(t.db, 'Outcomes A', 'AE');
  B = await makeTenant(t.db, 'Outcomes B', 'IN');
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
  for (const tenant of [A, B])
    await t.db.withTenant(tenant.tenantId, (tx) =>
      ensureInquirySetup(ctx(tx, new Date('2026-01-01T08:00:00Z'))),
    );
  // June at the first Location: four Inquiries (one open, two won, one lost); at the second: one won; July: one open
  await inquiryIn(A, loc1, JUNE, 'open');
  await inquiryIn(A, loc1, JUNE, 'won');
  await inquiryIn(A, loc1, JUNE, 'won');
  await inquiryIn(A, loc1, JUNE, 'lost');
  await inquiryIn(A, loc2, JUNE, 'won');
  await inquiryIn(A, loc1, JULY, 'open');
  await recomputeAll(A, (l) => (l === loc1 ? AS_OF_OLD : AS_OF));
  // a month closed by the inactivity sweep under rule version 2 (stored as the recompute would store it)
  await t.db.withTenant(A.tenantId, async (tx) => {
    await sql`insert into platform.rollup (kind, definition_version, period, location_id, dimension, "values", data_as_of)
      values (${INQUIRY_OUTCOME.name}, ${INQUIRY_OUTCOME.definitionVersion}, '2026-08-01'::date, ${loc1}, '',
              ${JSON.stringify({ total: 2, open: 0, won: 0, lost: 2, lostBy: { explicit: 0, inactivity: 2, automation: 0 }, ruleVersions: [2] })}::jsonb,
              ${AS_OF})`.execute(tx.db);
  });
  await inquiryIn(B, B.locationIds[0] as string, JUNE, 'lost');
  await recomputeAll(B);

  await member(A.tenantId, 'viewer', ['reports.view']);
  await member(A.tenantId, 'loc2-viewer', [], { id: loc2, perms: ['reports.view'] });
  await member(A.tenantId, 'nobody', ['contacts.view']);
  await member(B.tenantId, 'viewer-b', ['reports.view']);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (who: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(people[who] as string) });
const outcomes = async (who: string, from = JUNE, to = JULY): Promise<Json> => {
  // June and July by default
  const res = await get(who, `/v1/reports/outcomes?from=${from}&to=${to}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text);
  validate('OutcomeReport', body);
  return body;
};
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};
const cell = (body: Json, period: string, locationId: string) =>
  body.data.find((r: Json) => r.period === period && r.location_id === locationId);

describe('GET /v1/reports/outcomes', () => {
  it('counts open, won and lost per Location and month, lost by why, with "data as of"', async () => {
    const r = await outcomes('viewer');
    expect(r.data_as_of).toBe(AS_OF_OLD.toISOString()); // the oldest among the rows shown
    expect(cell(r, JUNE, loc1)).toEqual({
      period: JUNE,
      location_id: loc1,
      total: 4,
      open: 1,
      won: 2,
      lost: 1,
      lost_by: { explicit: 1, inactivity: 0, automation: 0 },
      rule_versions: [],
      pending: false,
    });
    expect(cell(r, JUNE, loc2)).toMatchObject({ total: 1, won: 1, open: 0, lost: 0 });
    expect(cell(r, JULY, loc1)).toMatchObject({ total: 1, open: 1 });
    // every Inquiry is open, won or lost: the parts add to the whole
    for (const row of r.data) expect(row.open + row.won + row.lost).toBe(row.total);
  });

  it('equals the live view for the same Location and month', async () => {
    // the stored numbers equal what the live view says for the same month and Location
    const live = await t.db.withTenant(A.tenantId, async (tx) =>
      sql<{ outcome: string; n: number }>`
        select outcome, count(*)::int as n from platform.rv_funnel_inquiry
        where stage_id is not null and location_id = ${loc1} and created_month = ${JUNE}::date
        group by outcome`.execute(tx.db),
    );
    const byOutcome = Object.fromEntries(live.rows.map((x) => [x.outcome, x.n]));
    const r = await outcomes('viewer', JUNE, JUNE);
    const june = cell(r, JUNE, loc1);
    expect({ open: june.open, won: june.won, lost: june.lost }).toEqual({
      open: byOutcome.open ?? 0,
      won: byOutcome.won ?? 0,
      lost: byOutcome.lost ?? 0,
    });
  });

  it('shows the inactivity rule version and the automatic closes behind a month', async () => {
    const r = await outcomes('viewer', '2026-08-01', '2026-08-01');
    expect(r.data).toEqual([
      {
        period: '2026-08-01',
        location_id: loc1,
        total: 2,
        open: 0,
        won: 0,
        lost: 2,
        lost_by: { explicit: 0, inactivity: 2, automation: 0 },
        rule_versions: [2],
        pending: false,
      },
    ]);
  });

  it('says null and nothing else when the range has no rows', async () => {
    expect(await outcomes('viewer', '2025-01-01', '2025-03-01')).toEqual({ data_as_of: null, data: [] });
  });

  it('covers only the Locations the viewer may report on, and the oldest recompute among them', async () => {
    const r = await outcomes('loc2-viewer');
    expect(r.data.map((x: Json) => x.location_id)).toEqual([loc2]);
    expect(cell(r, JUNE, loc2)?.won).toBe(1);
    // the first Location's older recompute time must not show through to a viewer who cannot see that Location
    expect(r.data_as_of).toBe(AS_OF.toISOString());
  });

  it('marks a cell whose recompute is waiting', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .insertInto('platform.rollup_dirty')
        .values({
          kind: INQUIRY_OUTCOME.name,
          definition_version: INQUIRY_OUTCOME.definitionVersion,
          period: JUNE,
          location_id: loc1,
          dimension: '',
          marked_at: clock.now(),
        })
        .execute();
    });
    const r = await outcomes('viewer');
    expect(cell(r, JUNE, loc1).pending).toBe(true);
    expect(cell(r, JUNE, loc2).pending).toBe(false);
    expect(cell(r, JULY, loc1).pending).toBe(false);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.deleteFrom('platform.rollup_dirty').execute();
    });
  });

  it('needs reports.view and a valid range', async () => {
    await problem(await get('nobody', `/v1/reports/outcomes?from=${JUNE}&to=${JULY}`), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/outcomes?from=${JUNE}&to=${JULY}`)).status).toBe(401);
    for (const q of ['from=2026-06-15&to=2026-07-01', `from=${JULY}&to=${JUNE}`, `from=${JUNE}`])
      await problem(await get('viewer', `/v1/reports/outcomes?${q}`), 'bad_request');
  });

  it("never shows another tenant's numbers, in either direction", async () => {
    const b = await outcomes('viewer-b');
    expect(b.data).toHaveLength(1);
    expect(b.data[0]).toMatchObject({ total: 1, lost: 1, location_id: B.locationIds[0] });
    const a = await outcomes('viewer');
    expect(JSON.stringify(a)).not.toContain(B.locationIds[0] as string);
  });

  it('carries no personal data, no revenue and a no-store header', async () => {
    const res = await get('viewer', `/v1/reports/outcomes?from=${JUNE}&to=${JULY}`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.text()).not.toMatch(/Outcome Person|revenue|amount/i);
  });
});
