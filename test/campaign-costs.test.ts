// M16-16 (PADR-012, 052, 101; outline .local/m16-plans/m16-16-outline.md, tests 1 to 6): the campaign costs a business types.
// Real PostgreSQL 18, the real HTTP routes; synthetic data only; time from the TestClock.
//
// What it proves:
//   Another tenant (tenant B) against tenant A's field and cost. Routes: GET and PUT /v1/reports/campaigns/costs, DELETE /v1/reports/campaigns/costs/:id
//   1 isolation: another business's field reads as `omitted`, a write naming it or another business's cost id is 404, and
//     nothing of the other business changes; each business reads its own amounts only;
//   2 rights: reading needs `reports.view` at every Location (some Locations, or none, is 403); writing needs
//     `tracking.manage` (403 without it, whatever else the caller holds); `reports.view` alone writes nothing;
//   3 money: whole minor units only (a fraction, a negative amount or one above the limit is 400); 0 is a typed zero, never
//     "nothing typed"; a large amount comes back exact; the currency is a real ISO 4217 code (lowercase or unknown is 400);
//   4 currencies apart: one option in one month may hold amounts in two currencies; they stay two rows, never added;
//   5 one amount per field, option, month and currency: a second PUT changes the same row (version + 1), the same amount
//     again changes nothing; an option and currency named twice is 400; a removal needs If-Match (428 without, 412 stale);
//   6 audit: a set and a removal each write one entry with the field, month, currency and amount only (ids and numbers);
//   and the owner's point (2026-12-26): retiring an option or removing the field's URL mappings never loses a typed amount;
//   it is listed with `option_retired` or `field_offered: false`, can be removed, and takes no new amount.
// Not here: the export, the move, a cancelled move and the restore (test/campaign-costs-restore.test.ts), the table's rules
// (test/proofs/a1-m16-campaign-cost.test.ts), the screen.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions } from '../src/modules/contact/index.ts';
import {
  ensureInquirySetup,
  type InquiryCtx,
  registerCampaignCostRoutes,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { addUrlValue, addUrlValueMap, removeUrlValueMap } from '../src/modules/inquiry/tracking.ts';
import { ensureTrackingRows } from '../src/modules/inquiry/tracking-setup.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import {
  createFieldDefinition,
  type FieldDefinition,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { createReporting, createReportingRegistry, reportingImpls } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-12-26T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const reporting = createReporting({
  clock,
  registry,
  bus,
  rollups: createReportingRegistry(),
  impls: reportingImpls,
});
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
const PATH = '/v1/reports/campaigns/costs';
const NOV = '2026-11-01';
const DEC = '2026-12-01';

// ---- the contract: every answer is checked against the schema api/openapi.yaml declares --------------------------------
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
function contract(method: 'get' | 'put', value: unknown): void {
  const schema = spec.paths?.[PATH]?.[method]?.responses?.['200']?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`the contract has no ${method.toUpperCase()} ${PATH} with a 200 answer`);
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${method} ${PATH}: ${JSON.stringify(v.errors)}`);
}

let t: TestDb;
let api: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  registry.register(idempotencyExpireKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
      registerCampaignCostRoutes(server.app, server.pipeline, { clock });
    },
  });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers -----------------------------------------------------------------------------------------------------------
interface Biz {
  tenant: Tenant;
  field: FieldDefinition;
  opt: { spring: string; summer: string; autumn: string };
  mapIds: string[];
}

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) =>
  ({ tx, clock, registry, bus, reporting, actor, origin: 'user' }) as unknown as InquiryCtx;

/** a business with one campaign field (three options) the report offers, through one URL mapping per option */
async function business(): Promise<Biz> {
  const tenant = await makeTenant(t.db, `Campaign cost ${++seq}`, 'AE');
  await t.db.withTenant(tenant.tenantId, (tx) => ensureTrackingRows(tx, clock, actor));
  const field = await t.db.withTenant(tenant.tenantId, (tx) =>
    createFieldDefinition(tx, clock, permissions, actor, {
      entityType: 'inquiry',
      permission: null,
      key: 'campaign_group',
      label: 'Campaign group',
      type: 'choice',
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }, { label: 'Autumn' }],
    } as never),
  );
  const [spring, summer, autumn] = field.options.map((o) => o.id) as [string, string, string];
  const mapIds = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = ctx(tx);
    await ensureInquirySetup(c);
    await addUrlValue(c as never, { name: 'ad_theme' });
    const ids: string[] = [];
    for (const [optionId, pattern] of [
      [spring, 'spr'],
      [summer, 'sum'],
      [autumn, 'aut'],
    ] as const)
      ids.push(
        (
          await addUrlValueMap(c as never, {
            urlName: 'ad_theme',
            fieldId: field.id,
            optionId,
            match: 'starts_with',
            pattern,
          })
        ).id,
      );
    return ids;
  });
  return { tenant, field, opt: { spring, summer, autumn }, mapIds };
}

/** a member with `perms`, tenant-wide, or at one Location only */
async function member(tenant: Tenant, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(
    tenant.tenantId,
    async (tx) =>
      (
        await tx.db
          .insertInto('iam.membership')
          .values({ identity_id: identityId })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  if (!locationId) return makeSession(t.db, tenant.tenantId, membershipId, clock.now(), perms);
  await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
  return makeSession(t.db, tenant.tenantId, membershipId, clock.now(), []);
}
const owner = (b: Biz) => member(b.tenant, ['reports.view', 'tracking.manage']);

const get = (cookie: string, query: string) => fetch(`${api.base}${PATH}?${query}`, withSession(cookie));
const put = (cookie: string, body: unknown) =>
  fetch(`${api.base}${PATH}`, {
    method: 'PUT',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: JSON.stringify(body),
  });
const del = (cookie: string, id: string, ifMatch?: string) =>
  fetch(`${api.base}${PATH}/${id}`, {
    method: 'DELETE',
    ...withSession(cookie, { 'idempotency-key': uuidv7(), ...(ifMatch ? { 'if-match': ifMatch } : {}) }),
  });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
  return b;
};
const range = (b: Biz, from = NOV, to = DEC) => `field_id=${b.field.id}&from=${from}&to=${to}`;
async function list(cookie: string, b: Biz, from = NOV, to = DEC): Promise<Json> {
  const res = await get(cookie, range(b, from, to));
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  contract('get', body);
  return body;
}
async function set(cookie: string, b: Biz, month: string, rows: Json[]): Promise<Json[]> {
  const res = await put(cookie, { field_id: b.field.id, month, rows });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  contract('put', body);
  return body.data;
}
const auditOf = async (tenantId: string, action: string) =>
  (
    await root.query(
      'select entity_type, entity_id, data from platform.audit_log where tenant_id = $1 and action = $2 order by id',
      [tenantId, action],
    )
  ).rows as { entity_type: string; entity_id: string; data: Record<string, unknown> }[];
const tableRows = async (tenantId: string) =>
  (
    await root.query(
      `select id, field_id, option_id, to_char(month, 'YYYY-MM-DD') as month, currency, amount_minor::text, version
         from inquiry.campaign_cost where tenant_id = $1 order by id`,
      [tenantId],
    )
  ).rows;

// ---- 1 isolation ---------------------------------------------------------------------------------------------------------
describe('each business sees and changes only its own costs', () => {
  it("another business's field reads as omitted, a write naming it or another business's cost is 404, and nothing changes", async () => {
    const [a, b] = [await business(), await business()];
    const [ca, cb] = [await owner(a), await owner(b)];
    const [rowA] = await set(ca, a, NOV, [
      { option_id: a.opt.spring, currency: 'AED', amount_minor: 150_000 },
    ]);
    await set(cb, b, NOV, [{ option_id: b.opt.spring, currency: 'AED', amount_minor: 99_000 }]);
    const beforeA = await tableRows(a.tenant.tenantId);
    // the control: each reads its own
    expect((await list(ca, a)).data.map((r: Json) => r.amount_minor)).toEqual([150_000]);
    expect((await list(cb, b)).data.map((r: Json) => r.amount_minor)).toEqual([99_000]);
    // B asks for A's field: omitted, like an unknown one, never A's numbers
    const asB = await (await get(cb, range(a))).json();
    expect(asB).toEqual({ omitted: true, field_offered: false, data: [] });
    expect(await (await get(cb, range({ ...a, field: { ...a.field, id: uuidv7() } }))).json()).toEqual(asB);
    // B writes for A's field, or removes A's cost: 404, as an unknown field or id
    await problem(
      await put(cb, {
        field_id: a.field.id,
        month: NOV,
        rows: [{ option_id: a.opt.spring, currency: 'AED', amount_minor: 1 }],
      }),
      'not_found',
    );
    await problem(await del(cb, rowA.id, `"${rowA.version}"`), 'not_found');
    await problem(await del(cb, uuidv7(), '"1"'), 'not_found');
    expect(await tableRows(a.tenant.tenantId)).toEqual(beforeA);
  });
});

// ---- 2 rights --------------------------------------------------------------------------------------------------------------
describe('who may read and who may type', () => {
  it('reading needs reports.view at every Location; typing needs tracking.manage; reports.view alone types nothing', async () => {
    const b = await business();
    const second = await t.db.withTenant(
      b.tenant.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    const viewer = await member(b.tenant, ['reports.view']);
    const oneLocation = await member(b.tenant, ['reports.view'], b.tenant.locationIds[0]);
    const nobody = await member(b.tenant, ['inquiries.view']);
    const manager = await member(b.tenant, ['tracking.manage']);
    const row = { option_id: b.opt.summer, currency: 'AED', amount_minor: 10_000 };
    // a viewer of everything reads; one Location of two, or no right, is 403
    expect((await list(viewer, b)).data).toEqual([]);
    expect(second).toBeTruthy();
    await problem(await get(oneLocation, range(b)), 'forbidden');
    await problem(await get(nobody, range(b)), 'forbidden');
    // reports.view types nothing and removes nothing; tracking.manage types without reading the report
    await problem(await put(viewer, { field_id: b.field.id, month: NOV, rows: [row] }), 'forbidden');
    const [typed] = await set(manager, b, NOV, [row]);
    await problem(await del(viewer, typed.id, `"${typed.version}"`), 'forbidden');
    await problem(await get(manager, range(b)), 'forbidden');
    expect((await list(viewer, b)).data.map((r: Json) => r.id)).toEqual([typed.id]);
  });
});

// ---- 3 and 4 money and currencies ------------------------------------------------------------------------------------------
describe('money is whole minor units in a real currency, and currencies stay apart', () => {
  it('a fraction, a negative amount, one above the limit, a bad currency or a day that is not the first is 400; 0 stays 0', async () => {
    const b = await business();
    const c = await owner(b);
    const one = (r: Json, month = NOV) => put(c, { field_id: b.field.id, month, rows: [r] });
    const base = { option_id: b.opt.spring, currency: 'AED' };
    for (const amount_minor of [1.5, -1, 100_000_000_000_001])
      await problem(await one({ ...base, amount_minor }), 'bad_request');
    for (const currency of ['aed', 'ZZZ', 'AE', 'AEDX'])
      await problem(await one({ ...base, currency, amount_minor: 100 }), 'bad_request');
    for (const month of ['2026-11-15', '2026-13-01', '11/2026-01'])
      await problem(await one({ ...base, amount_minor: 100 }, month), 'bad_request');
    expect(await tableRows(b.tenant.tenantId)).toEqual([]);
    // 0 is a typed zero, and the largest amount comes back exact
    const rows = await set(c, b, NOV, [
      { ...base, amount_minor: 0 },
      { option_id: b.opt.summer, currency: 'AED', amount_minor: 99_999_999_999_999 },
    ]);
    expect(rows.map((r: Json) => r.amount_minor)).toEqual([0, 99_999_999_999_999]);
    expect((await list(c, b)).data.map((r: Json) => r.amount_minor).sort()).toEqual(
      [0, 99_999_999_999_999].sort(),
    );
  });

  it('one option in one month holds AED and INR as two rows; neither is converted or added to the other', async () => {
    const b = await business();
    const c = await owner(b);
    await set(c, b, NOV, [
      { option_id: b.opt.spring, currency: 'AED', amount_minor: 120_000 },
      { option_id: b.opt.spring, currency: 'INR', amount_minor: 2_500_000 },
    ]);
    await set(c, b, DEC, [{ option_id: b.opt.spring, currency: 'AED', amount_minor: 80_000 }]);
    const got = (await list(c, b)).data.map((r: Json) => [r.month, r.option_id, r.currency, r.amount_minor]);
    expect(got).toEqual([
      [NOV, b.opt.spring, 'AED', 120_000],
      [NOV, b.opt.spring, 'INR', 2_500_000],
      [DEC, b.opt.spring, 'AED', 80_000],
    ]);
    // the months asked for only
    expect((await list(c, b, DEC, DEC)).data.map((r: Json) => r.month)).toEqual([DEC]);
  });
});

// ---- 5 and 6 one amount per key, If-Match, audit ---------------------------------------------------------------------------
describe('one amount per field, option, month and currency; removal with If-Match; every change audited', () => {
  it('a second PUT changes the same row, the same amount changes nothing, a pair named twice is 400, and each change is audited', async () => {
    const b = await business();
    const c = await owner(b);
    const row = { option_id: b.opt.autumn, currency: 'AED', amount_minor: 50_000 };
    const [first] = await set(c, b, NOV, [row]);
    expect(first.version).toBe(1);
    const [second] = await set(c, b, NOV, [{ ...row, amount_minor: 65_000, version: 1 }]);
    expect({ id: second.id, version: second.version, amount: second.amount_minor }).toEqual({
      id: first.id,
      version: 2,
      amount: 65_000,
    });
    const [same] = await set(c, b, NOV, [{ ...row, amount_minor: 65_000, version: 2 }]);
    expect(same.version).toBe(2);
    await problem(
      await put(c, { field_id: b.field.id, month: NOV, rows: [row, { ...row, amount_minor: 1 }] }),
      'bad_request',
    );
    expect(await tableRows(b.tenant.tenantId)).toHaveLength(1);
    const audits = await auditOf(b.tenant.tenantId, 'inquiry.campaign_cost_set');
    expect(audits.map((a) => a.data)).toEqual([
      { field_id: b.field.id, month: NOV, currency: 'AED', amount_minor: 50_000 },
      { field_id: b.field.id, month: NOV, currency: 'AED', amount_minor: 65_000 },
    ]);
    expect(audits.every((a) => a.entity_type === 'campaign_cost' && a.entity_id === first.id)).toBe(true);
  });

  it('a removal needs If-Match: 428 without, 412 when stale, 204 with the version, 404 the second time; audited', async () => {
    const b = await business();
    const c = await owner(b);
    const [row] = await set(c, b, NOV, [{ option_id: b.opt.spring, currency: 'INR', amount_minor: 700_000 }]);
    await set(c, b, NOV, [{ option_id: b.opt.spring, currency: 'INR', amount_minor: 710_000, version: 1 }]);
    await problem(await del(c, row.id), 'precondition_required');
    await problem(await del(c, row.id, '"1"'), 'precondition_failed');
    expect(await tableRows(b.tenant.tenantId)).toHaveLength(1);
    expect((await del(c, row.id, '"2"')).status).toBe(204);
    await problem(await del(c, row.id, '"2"'), 'not_found');
    expect(await tableRows(b.tenant.tenantId)).toEqual([]);
    expect((await auditOf(b.tenant.tenantId, 'inquiry.campaign_cost_removed')).map((a) => a.data)).toEqual([
      { field_id: b.field.id, month: NOV, currency: 'INR', amount_minor: 710_000 },
    ]);
  });

  it('a second person never overwrites typed money unseen: no version on a row that is there is 428, an old one 412, and nothing of the PUT is kept', async () => {
    const b = await business();
    const c = await owner(b);
    const [row] = await set(c, b, NOV, [{ option_id: b.opt.spring, currency: 'AED', amount_minor: 10_000 }]);
    // the other person changed it meanwhile: version 2 now
    await set(c, b, NOV, [{ option_id: b.opt.spring, currency: 'AED', amount_minor: 12_000, version: 1 }]);
    const before = await tableRows(b.tenant.tenantId);
    const fresh = { option_id: b.opt.summer, currency: 'AED', amount_minor: 7_000 };
    for (const [version, code] of [
      [undefined, 'precondition_required'],
      [null, 'precondition_required'],
      [1, 'precondition_failed'],
    ] as const)
      await problem(
        await put(c, {
          field_id: b.field.id,
          month: NOV,
          // a new row first: it is not kept when the second one is refused
          rows: [
            fresh,
            {
              option_id: b.opt.spring,
              currency: 'AED',
              amount_minor: 99_000,
              ...(version === undefined ? {} : { version }),
            },
          ],
        }),
        code,
      );
    expect(await tableRows(b.tenant.tenantId)).toEqual(before);
    expect(before.map((r) => r.amount_minor)).toEqual(['12000']);
    expect(row.version).toBe(1);
  });

  it('a PUT that meets a DELETE of the same row at the same moment inserts it again, never a 500', async () => {
    const b = await business();
    const c = await owner(b);
    const [row] = await set(c, b, NOV, [{ option_id: b.opt.autumn, currency: 'INR', amount_minor: 40_000 }]);
    const racer = await t.raw('postgres');
    await racer.query('begin');
    await racer.query('delete from inquiry.campaign_cost where id = $1', [row.id]);
    // the PUT waits on the removal that is not committed yet, then finds the row gone
    const pending = put(c, {
      field_id: b.field.id,
      month: NOV,
      rows: [{ option_id: b.opt.autumn, currency: 'INR', amount_minor: 45_000, version: row.version }],
    });
    await new Promise((r) => setTimeout(r, 400));
    await racer.query('commit');
    const res = await pending;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.map((r: Json) => [r.amount_minor, r.version])).toEqual([[45_000, 1]]);
    expect((await tableRows(b.tenant.tenantId)).map((r) => r.amount_minor)).toEqual(['45000']);
    await racer.end();
  });

  it('an option the field does not have is 404 and writes nothing', async () => {
    const b = await business();
    const c = await owner(b);
    await problem(
      await put(c, {
        field_id: b.field.id,
        month: NOV,
        rows: [{ option_id: 'not_an_option', currency: 'AED', amount_minor: 5 }],
      }),
      'not_found',
    );
    expect(await tableRows(b.tenant.tenantId)).toEqual([]);
  });
});

// ---- the owner's point: a change of the field never loses a typed amount -----------------------------------------------------
describe('a change of the field keeps every typed amount and says so', () => {
  it('a retired option keeps its amount (option_retired); a field no longer offered keeps all (field_offered false), can be cleared, takes no new one', async () => {
    const b = await business();
    const c = await owner(b);
    const typed = await set(c, b, NOV, [
      { option_id: b.opt.spring, currency: 'AED', amount_minor: 30_000 },
      { option_id: b.opt.summer, currency: 'AED', amount_minor: 40_000 },
    ]);
    await t.db.withTenant(b.tenant.tenantId, (tx) =>
      updateFieldDefinition(tx, clock, actor, b.field.id, { retireOptionIds: [b.opt.spring] }),
    );
    const afterRetire = await list(c, b);
    expect(afterRetire.field_offered).toBe(true);
    expect(
      afterRetire.data
        .map((r: Json) => [r.option_id, r.amount_minor, r.option_retired])
        .sort((x: Json, y: Json) => x[1] - y[1]),
    ).toEqual([
      [b.opt.spring, 30_000, true],
      [b.opt.summer, 40_000, false],
    ]);
    // the report stops offering the field: every mapping removed
    await t.db.withTenant(b.tenant.tenantId, async (tx) => {
      for (const id of b.mapIds) await removeUrlValueMap(ctx(tx) as never, id);
    });
    const notOffered = await list(c, b);
    expect(notOffered.omitted).toBe(false);
    expect(notOffered.field_offered).toBe(false);
    expect(notOffered.data.map((r: Json) => r.id).sort()).toEqual(typed.map((r: Json) => r.id).sort());
    // no new amount for it, and the old ones are where they were
    await problem(
      await put(c, {
        field_id: b.field.id,
        month: DEC,
        rows: [{ option_id: b.opt.summer, currency: 'AED', amount_minor: 1 }],
      }),
      'not_found',
    );
    expect(await tableRows(b.tenant.tenantId)).toHaveLength(2);
    // they can be removed one by one; when the last is gone the field reads as omitted
    for (const r of notOffered.data) expect((await del(c, r.id, `"${r.version}"`)).status).toBe(204);
    expect(await (await get(c, range(b))).json()).toEqual({ omitted: true, field_offered: false, data: [] });
  });
});
