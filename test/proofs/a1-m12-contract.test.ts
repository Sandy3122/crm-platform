// Proof A1 over the whole contract (M12-17; claude/14 section 2a; PADR-003, 013, 019; the Stage 06 list 05d:685 "token for
// Tenant A never reads Tenant B"): every GET route of api/openapi.yaml, on the real composed API, asked by a service
// client's access token and by an administrator of one clinic. A detail route answers the other clinic's id exactly like
// an unknown one; a list holds no id of the other clinic. Each case also shows the other clinic reading its own record, so
// none passes by seeing nothing. The routes come from the contract, so a new GET without a record here fails. Synthetic
// data only. Search is a POST: a1-m8-coverage. Numbers in reports: a1-m7-routes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../src/platform/ids.ts';
import { type Captured, capture, stable } from '../support/api.ts';
import {
  asAdmin,
  asClient,
  type Clinic,
  fillPath,
  type Operation,
  operations,
  paramsOf,
  startWorld,
  type World,
} from '../support/contract-world.ts';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const gets = operations.filter((o) => o.method === 'GET' && o.secured);
// a notification type is named by a code every clinic has, so it is a setting of the caller's own clinic, not a record
const isDetail = (o: Operation) => o.path.includes('{') && !o.path.startsWith('/v1/notification-types/');
const detail = gets.filter(isDetail);
const lists = gets.filter((o) => !isDetail(o));

let w: World;
/** every id that is in the rows of one clinic and in none of the other's */
let onlyOf: Map<Clinic, Set<string>>;

async function idsIn(tenantId: string): Promise<Set<string>> {
  const columns = await w.root.query(
    `select c.table_schema || '.' || c.table_name as t, c.column_name as col
       from information_schema.columns c
       join information_schema.tables b using (table_schema, table_name)
      where c.data_type = 'uuid' and b.table_type = 'BASE TABLE' and exists (
        select 1 from information_schema.columns k
         where k.table_schema = c.table_schema and k.table_name = c.table_name and k.column_name = 'tenant_id')`,
  );
  const out = new Set<string>();
  for (const { t, col } of columns.rows) {
    const r = await w.root.query(`select distinct "${col}"::text as id from ${t} where tenant_id = $1`, [
      tenantId,
    ]);
    for (const { id } of r.rows) if (id) out.add(id);
  }
  return out;
}

beforeAll(async () => {
  w = await startWorld();
  const [a, b] = [await idsIn(w.A.tenantId), await idsIn(w.B.tenantId)];
  onlyOf = new Map([
    [w.A, new Set([...a].filter((x) => !b.has(x)))],
    [w.B, new Set([...b].filter((x) => !a.has(x)))],
  ]);
}, 180_000);
afterAll(async () => w?.stop());

const callers = { client: asClient, administrator: asAdmin };
const get = (path: string, headers: Record<string, string>) =>
  capture(`${w.base}${path}`, { headers, redirect: 'manual' });
const foreignIds = (body: string, of: Clinic) =>
  (body.match(UUID) ?? []).filter((x) => onlyOf.get(of)?.has(x));

/** The required query parameters of a list, with values of the given clinic. */
function query(op: Operation, of: Clinic): string {
  const { id: location } = paramsOf(of, '/v1/locations/');
  const { id: service } = paramsOf(of, '/v1/scheduling/services/');
  const values: Record<string, string> = {
    location_id: location as string,
    service_id: service as string,
    field_id: uuidv7(),
    entity_type: 'contact',
    from: '2026-12-20',
    to: '2026-12-26',
    month: '2026-12-01',
    period: '2026-12-01',
    step: 'enquiries',
  };
  // these two take a moment and availability a local day; the other reports take the first day of a month
  const day = (d: string) =>
    ['/v1/bookings', '/v1/reports/overbooking'].includes(op.path)
      ? `${d}T00:00:00Z`
      : op.path.startsWith('/v1/reports')
        ? '2026-12-01'
        : d;
  const q = new URLSearchParams();
  for (const p of op.params.filter((x) => x.in === 'query' && x.required)) {
    const v = p.name === 'from' || p.name === 'to' ? day(values[p.name] as string) : values[p.name];
    if (v === undefined) throw new Error(`${op.name}: no value for the required parameter ${p.name}`);
    q.set(p.name, v);
  }
  if (op.params.some((p) => p.name === 'limit')) q.set('limit', '50');
  return q.size ? `?${q}` : '';
}

describe('A1 M12: a detail route answers the other clinic’s id like an unknown one', () => {
  it.each(detail.map((o) => [o.path, o] as const))('%s', async (path) => {
    const named = (c: Clinic) =>
      Object.fromEntries(Object.entries(paramsOf(c, path)).filter(([k]) => path.includes(`{${k}}`)));
    const [mine, theirs] = [named(w.A), named(w.B)];
    const own = await Promise.all(Object.values(callers).map((as) => get(fillPath(path, theirs), as(w.B))));
    expect(
      own.map((r) => r.status),
      own.map((r) => r.body).join('\n'),
    ).toContain(200);

    const unknownOf = (p: Record<string, string>) =>
      Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.match(UUID) ? uuidv7() : v]));
    // the other clinic's record; and, where a path has two ids, its child under a parent of our own
    const child = Object.fromEntries(
      Object.entries(theirs).map(([k, v]) => [k, k === 'id' ? (mine.id as string) : v]),
    );
    const twoIds = Object.values(child).filter((v) => v.match(UUID)).length > 1;
    for (const [who, as] of Object.entries(callers)) {
      const cases: [Record<string, string>, Record<string, string>][] = [[theirs, unknownOf(theirs)]];
      if (twoIds) cases.push([child, { ...unknownOf(child), id: mine.id as string }]);
      for (const [foreign, unknown] of cases) {
        const f: Captured = await get(fillPath(path, foreign), as(w.A));
        const u: Captured = await get(fillPath(path, unknown), as(w.A));
        expect([403, 404], `${who}: ${f.body}`).toContain(f.status);
        expect(stable(f), who).toEqual(stable(u));
        expect(foreignIds(f.body, w.B), who).toEqual([]);
      }
    }
  });
});

describe('A1 M12: a list holds nothing of the other clinic', () => {
  // answers of counts, settings and codes, with no id to find; the test named here compares their values per clinic
  const M7 = 'test/proofs/a1-m7-routes.test.ts';
  const TYPES = 'test/notification-types-api.test.ts';
  const WITHOUT_IDS: Record<string, string> = {
    '/v1/notification-types': TYPES,
    '/v1/notification-types/{code}': TYPES,
    '/v1/notification-types/{code}/impact': TYPES,
    '/v1/notification-types/{code}/backfill': TYPES,
    '/v1/notification-types/{code}/send-report': TYPES,
    '/v1/notification-types/{code}/rollback-list': TYPES,
    '/v1/workflow-catalogue': 'none: the same for every clinic, from the code',
    '/v1/inquiry-settings/inactivity': 'test/inquiry-inactivity.test.ts',
    '/v1/auth/session/standing': "test/suspension.test.ts (the caller's own session)",
    '/v1/custom-field-settings': 'test/field-settings-api.test.ts',
    '/v1/security/ip-allowlist': 'test/http-ip-allowlist-admin.test.ts',
    '/v1/me/second-factor/totp': 'test/http-second-factor-list.test.ts',
    '/v1/me/second-factor/passkey': 'test/http-second-factor-passkey-list.test.ts',
    '/v1/sign-in-policy': 'test/http-sign-in-second-factor.test.ts',
    '/v1/usage': 'test/usage.test.ts',
    '/v1/billing': 'test/billing.test.ts',
    '/v1/integrations/lead-attention': 'test/lead-attention.test.ts',
    '/v1/reports/overbooking': 'test/overbooking-report-api.test.ts',
    '/v1/reports/funnel': M7,
    '/v1/reports/outcomes': M7,
    '/v1/reports/funnel-by-source': M7,
    '/v1/reports/queues': M7,
    '/v1/reports/attribution': M7,
    '/v1/reports/lost-reasons': M7,
    '/v1/reports/revenue-by-source': M7,
    '/v1/reports/lifetime-value': M7,
    '/v1/reports/breakdown/inquiries': M7,
  };

  it.each(lists.map((o) => [o.path, o] as const))('%s', async (path, op) => {
    let ids = 0;
    let answered = 0;
    for (const [who, as] of Object.entries(callers))
      for (const [clinic, other] of [
        [w.A, w.B],
        [w.B, w.A],
      ] as const) {
        const res = await get(
          `${fillPath(path, path.includes('{') ? paramsOf(clinic, path) : {})}${query(op, clinic)}`,
          as(clinic),
        );
        expect([200, 403], `${who}: ${res.body}`).toContain(res.status);
        expect(foreignIds(res.body, other), who).toEqual([]);
        if (res.status === 200) answered++;
        ids += foreignIds(res.body, clinic).length;
      }
    // the two revenue reports answer nobody while the platform switch for revenue is off (Q-018)
    const switchedOff = /revenue-by-source|lifetime-value/.test(path);
    expect(answered > 0).toBe(!switchedOff);
    // the check can fail: the answer does name records, and they are the caller's own
    expect(ids > 0, `${path} names ${ids} records of its own clinic`).toBe(!(path in WITHOUT_IDS));
  });
});
