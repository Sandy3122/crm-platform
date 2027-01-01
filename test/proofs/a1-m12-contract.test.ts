// Proof A1 over the whole contract (M12-17; claude/14 section 2a; PADR-003, 013, 019; the Stage 06 list 05d:685 "token for
// Tenant A never reads Tenant B"): every GET route of api/openapi.yaml, on the real composed API, asked by a service
// client's access token and by an administrator of one clinic. A detail route answers the other clinic's id exactly like
// an unknown one; a list holds no id of the other clinic. Each case also shows the other clinic reading its own record, so
// none passes by seeing nothing. The routes come from the contract, so a new GET without a record here fails. Synthetic
// data only. Search is a POST: a1-m8-coverage. Numbers in reports: a1-m7-routes.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../src/platform/ids.ts';
import { type Captured, capture, stable } from '../support/api.ts';
import {
  asAdmin,
  asClient,
  type Clinic,
  createContractValidator,
  fillPath,
  type Operation,
  operations,
  paramsOf,
  startWorld,
  type World,
} from '../support/contract-world.ts';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const gets = operations.filter((o) => o.method === 'GET' && o.secured);
// a notification type is named by a code every clinic has, so it is a setting of the caller's own clinic, not a record; so is an
// AI provider (M15-IX group C: the business's own key for it)
const isDetail = (o: Operation) =>
  o.path.includes('{') && !o.path.startsWith('/v1/notification-types/') && !o.path.startsWith('/v1/ai/');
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
  // a person's second factors have no tenant: those of the clinic's members
  const own = await w.root.query(
    `select c.id::text from iam.identity_credential c join iam.membership m on m.identity_id = c.identity_id
      where m.tenant_id = $1`,
    [tenantId],
  );
  for (const { id } of own.rows) out.add(id);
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
    name: 'utm_campaign', // M16-03b: the URL name whose values no mapping matches
    kind: 'stage', // M16-08d B6b: "used by" asks about one record kind and its id
    id: '0190aaaa-0000-7000-8000-000000000001',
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

// ---- what each caller gets on its own clinic, written down: a refusal is never read as "the same as unknown" -----------
/** What a service client gets instead of 200, although it holds every permission; an administrator gets 200 everywhere. */
const CLIENT_GETS: Record<string, 403 | 404> = {
  // about the person who is signed in, or for people only
  '/v1/auth/session': 403,
  '/v1/auth/session/standing': 403,
  '/v1/me/second-factor/totp': 403,
  '/v1/me/second-factor/passkey': 403,
  '/v1/saved-views': 403,
  '/v1/saved-views/{id}': 403,
  '/v1/break-glass': 403,
  '/v1/reports/portfolio': 403,
  '/v1/exports/{id}': 403,
  '/v1/exports/{id}/files/{name}': 403,
  '/v1/service-clients': 403,
  '/v1/service-clients/{id}': 403,
  '/v1/service-clients/{id}/usage': 403,
  '/v1/service-clients/{id}/grants': 403,
  // M17-14: a person pays, on the provider's own page
  '/v1/billing/online': 403,
  // M17-22: platform notices are for the people who work in the business
  '/v1/notices': 403,
  // M15-IX group C: the business's AI set-up is for a staff member's own session
  '/v1/ai/settings': 403,
  '/v1/ai/keys/{provider}/models': 403,
  // a bulk job is shown to the one who started it, here the administrator
  '/v1/inquiries/bulk-jobs/{id}': 404,
  '/v1/inquiries/bulk-jobs/{id}/items': 404,
};
/** 403 for everyone: the two revenue reports, while the platform switch for revenue is off (Q-018) */
const SWITCHED_OFF = new Set(['/v1/reports/revenue-by-source', '/v1/reports/lifetime-value']);
/** 404 for everyone: the Google account lists exist only when the deployment has Google's wider access (M16-14c; test/ad-google-lists.test.ts) */
const NOT_THERE = new Set([
  '/v1/ad-results/connections/google/accounts',
  '/v1/ad-results/connections/google/accounts/{id}/conversion-actions',
]);
/**
 * 400 for the administrator: the model list is read from the AI provider with the business's key, and the world sets up no AI
 * (no live vendor in a test; the operator's AI switch is off). Its working answer: test/ai-settings-api.test.ts, with a fake one.
 */
const AI_NOT_SET_UP = new Set(['/v1/ai/keys/{provider}/models']);
type Who = keyof typeof callers;
const onOwnClinic = (who: Who, path: string) =>
  NOT_THERE.has(path)
    ? 404
    : SWITCHED_OFF.has(path)
      ? 403
      : who === 'client'
        ? (CLIENT_GETS[path] ?? 200)
        : AI_NOT_SET_UP.has(path)
          ? 400
          : 200;

const validator = createContractValidator();
/** The caller's own clinic answers: the status in the table, a body the contract allows, and no id of the other clinic. */
async function ownAnswer(op: Operation, who: Who, of: Clinic, other: Clinic): Promise<string> {
  const path = fillPath(op.path, op.path.includes('{') ? paramsOf(of, op.path) : {});
  const res = await get(`${path}${query(op, of)}`, callers[who](of));
  expect(res.status, `${who} ${path}: ${res.body.slice(0, 300)}`).toBe(onOwnClinic(who, op.path));
  if (res.status === 200 && op.ok)
    expect(validator(op.ok, JSON.parse(res.body)), `${who} ${path}`).toEqual([]);
  expect(foreignIds(res.body, other), `${who} ${path}`).toEqual([]);
  return res.body;
}

describe('A1 M12: a detail route answers the other clinic’s id like an unknown one', () => {
  it.each(detail.map((o) => [o.path, o] as const))('%s', async (path, op) => {
    const named = (c: Clinic) =>
      Object.fromEntries(Object.entries(paramsOf(c, path)).filter(([k]) => path.includes(`{${k}}`)));
    const [mine, theirs] = [named(w.A), named(w.B)];
    const unknownOf = (p: Record<string, string>) =>
      Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.match(UUID) ? uuidv7() : v]));
    // the other clinic's record; and, where a path has two ids, its child under a parent of our own
    const child = Object.fromEntries(
      Object.entries(theirs).map(([k, v]) => [k, k === 'id' ? (mine.id as string) : v]),
    );
    const cases: [Record<string, string>, Record<string, string>][] = [[theirs, unknownOf(theirs)]];
    if (Object.values(child).filter((v) => v.match(UUID)).length > 1)
      cases.push([child, { ...unknownOf(child), id: mine.id as string }]);
    for (const who of Object.keys(callers) as Who[]) {
      await ownAnswer(op, who, w.B, w.A);
      await ownAnswer(op, who, w.A, w.B);
      for (const [foreign, unknown] of cases) {
        const f: Captured = await get(fillPath(path, foreign), callers[who](w.A));
        const u: Captured = await get(fillPath(path, unknown), callers[who](w.A));
        expect(f.status, `${who}: ${f.body}`).toBe(onOwnClinic(who, path) === 403 ? 403 : 404);
        expect(stable(f), who).toEqual(stable(u));
      }
    }
  });
});

describe('A1 M12: a list holds nothing of the other clinic', () => {
  // Answers with no id to find. The case named here, in the file named here, compares the VALUES of two clinics; this file
  // proves for them only the status, the shape and that no id of the other clinic slipped in.
  const M7 = 'test/proofs/a1-m7-routes.test.ts';
  const TYPES = ['test/notification-types-api.test.ts', 'B sees five types off and empty'] as const;
  const VALUES: Record<string, readonly [file: string, title: string]> = {
    '/v1/notification-types/{code}/impact': TYPES,
    '/v1/notification-types/{code}/send-report': TYPES,
    '/v1/notification-types/{code}/rollback-list': TYPES,
    '/v1/auth/session/standing': ['test/http-csrf.test.ts', 'the other tenant stays active'],
    '/v1/custom-field-settings': ['test/field-settings-api.test.ts', "nor shows in B's GET"],
    '/v1/sign-in-policy': ['test/http-sign-in-second-factor.test.ts', "isolation: tenant A's policy"],
    '/v1/usage': ['test/usage.test.ts', "isolation: another tenant's counter"],
    // M16-08b: the list names fields by `inquiry.cf_<hex>` (no uuid), so its isolation case is compared in its own file
    '/v1/workflow-condition-fields': [
      'test/workflow-fact-conditions.test.ts',
      "isolation: tenant A's fields never reach the list of tenant B, and each sees its own",
    ],
    // M16-08c: the fields a "set a field" step may name; it too names fields by `inquiry.cf_<hex>`
    '/v1/workflow-action-fields': [
      'test/workflow-lead-repairs.test.ts',
      "isolation: tenant A's fields never reach the list of tenant B, and each sees its own",
    ],
    ...Object.fromEntries(
      [
        'funnel',
        'outcomes',
        'funnel-by-source',
        'queues',
        'attribution',
        'lost-reasons',
        'revenue-by-source',
        'lifetime-value',
        'breakdown/inquiries',
        'campaigns',
      ].map((r) => [`/v1/reports/${r}`, [M7, `path: '/v1/reports/${r}'`]]),
    ),
    // M16-16: the read takes a field of the clinic (the table's field id is a made-up one); the case reads another business's field
    '/v1/reports/campaigns/costs': [
      'test/campaign-costs.test.ts',
      "another business's field reads as omitted, a write naming it or another business's cost is 404",
    ],
    '/v1/ad-results/connections/google/accounts': [
      'test/ad-google-lists.test.ts',
      'B (and A in another session) never reads with A’s pick',
    ],
    // M16-03b: URL names have no id; the case compares the lists of two businesses
    '/v1/tracking/url-values': ['test/tracking-routes.test.ts', 'each business lists only its own'],
    '/v1/tracking/names-seen': ['test/tracking-routes.test.ts', 'each business its own'],
    // M16-03b part 2: values come from the leads of one business and carry no id; the state of a fill has none either
    '/v1/tracking/unmapped-values': ['test/tracking-unmapped-values.test.ts', 'isolation: another business'],
    // M16-08d B6b: "used by" names an automation only when one uses the record asked about; the case compares two businesses
    '/v1/workflow-uses': ['test/workflow-b6-uses.test.ts', "isolation: another business's automation"],
    '/v1/tracking/fill': [
      'test/tracking-fill.test.ts',
      'a run of one business neither fills nor shows in the other',
    ],
    // M17-14: the business's own payment links and renewal; the case shows the other business none of them
    '/v1/billing/online': ['test/billing-pay.test.ts', 'the other business sees none of it'],
    // M17-22: the notices our team wrote for some businesses; the case shows them only to those businesses
    '/v1/notices': [
      'test/notices.test.ts',
      'by plan, by country and for chosen businesses; the audience count agrees',
    ],
    // M15-S7: the business's switch "make leads from new WhatsApp chats" has no id; the case compares two businesses
    '/v1/integrations/whatsapp/chat-leads': [
      'test/whatsapp-tracking-settings.test.ts',
      'isolation: another business keeps its own setting, both ways',
    ],
    // M15-IX group A: the inbox folder counts are numbers only; the case compares two businesses and two Locations
    '/v1/conversations/counts': [
      'test/inbox-assign.test.ts',
      'counts never cross businesses or Locations, and follow the folders',
    ],
    // M15-IX group C: the AI set-up has no id of a record (provider and job codes); the case compares two businesses
    '/v1/ai/settings': ['test/ai-settings-api.test.ts', "isolation: another business's AI set-up"],
    '/v1/ai/keys/{provider}/models': [
      'test/ai-settings-api.test.ts',
      "isolation: another business's AI set-up",
    ],
    // no case elsewhere: compared below, in this file
    '/v1/notification-types/{code}/backfill': [import.meta.filename, 'has no id and no other test'],
    '/v1/inquiry-settings/inactivity': [import.meta.filename, 'has no id and no other test'],
  };
  const SAME_FOR_ALL = new Set(['/v1/workflow-catalogue', '/v1/signup/options', '/v1/workflow-examples']); // from the code, not from a clinic

  it.each(lists.map((o) => [o.path, o] as const))('%s', async (path, op) => {
    let ids = 0;
    for (const who of Object.keys(callers) as Who[]) {
      ids += foreignIds(await ownAnswer(op, who, w.A, w.B), w.A).length;
      ids += foreignIds(await ownAnswer(op, who, w.B, w.A), w.B).length;
    }
    // the check can fail: the answers name records of the caller's own clinic, or the table says where they are compared
    if (ids === 0 && !SAME_FOR_ALL.has(path)) {
      const [file, title] = VALUES[path] ?? [];
      expect(
        file,
        `${path} names no record: add a row in contract-world.ts, or the test that compares it`,
      ).toBeDefined();
      expect(readFileSync(file as string, 'utf8')).toContain(title);
    } else expect(VALUES[path], `${path} names records now: take it out of the table`).toBeUndefined();
  });

  it('what has no id and no other test: the backfill of a type and the inactivity days of B do not show in A', async () => {
    const read = async (path: string, c: Clinic) => JSON.parse((await get(path, asAdmin(c))).body);
    const [backfill, days] = ['/v1/notification-types/reminder/backfill', '/v1/inquiry-settings/inactivity'];
    const before = [await read(backfill, w.A), await read(days, w.A)];
    await w.root.query(
      `update platform.notification_type set backfill_armed_at = $2, backfill_armed_runs = 7
        where tenant_id = $1 and type_code = 'reminder'`,
      [w.B.tenantId, w.clock.now()],
    );
    await w.root.query('update platform.parameter_version set value = 77 where tenant_id = $1', [
      w.B.tenantId,
    ]);
    expect(await read(backfill, w.B)).toMatchObject({ armed_at: w.clock.now().toISOString() });
    expect(JSON.stringify(await read(days, w.B))).toContain('77');
    expect([await read(backfill, w.A), await read(days, w.A)]).toEqual(before);
  });
});
