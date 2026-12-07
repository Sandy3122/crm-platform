// GET /v1/reports/breakdown/inquiries (M7-12; PADR-052 05d 211-216): one choice or yes/no custom field counted by value over
// the leads created in the months asked for. Only a filterable field; a field the viewer cannot read is omitted, with the
// same answer as a field that does not exist; counts only over leads the viewer may open (Location scope of reports.view
// and inquiries.view, a held Contact's leads left out); two tenants. Real PostgreSQL over HTTP. Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  registerContactPermissions,
  registerContactRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import { registerInquiryPermissions, registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import {
  archiveFieldDefinition,
  createFieldDefinition,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let loc1: string;
let loc2: string;
let manager: string;
let managerB: string;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RANGE = 'from=2026-11-01&to=2026-11-01';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const membershipByCookie = new Map<string, string>();
async function member(tenantId: string, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    const cookie = await makeSession(t.db, tenantId, membershipId, api.clock.now(), []);
    membershipByCookie.set(cookie, membershipId);
    return cookie;
  }
  const cookie = await makeSession(t.db, tenantId, membershipId, api.clock.now(), perms);
  membershipByCookie.set(cookie, membershipId);
  return cookie;
}

const send = (method: string, cookie: string, path: string, body?: unknown) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { ...withSession(cookie) });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};

let seq = 0;
async function lead(cookie: string, locationId: string, custom: Record<string, unknown>) {
  const c = await send('POST', cookie, '/v1/contacts', {
    name: `Breakdown Person ${++seq}`,
    location_id: locationId,
  });
  expect(c.status).toBe(201);
  const contactId = (await c.json()).id as string;
  const i = await send('POST', cookie, '/v1/inquiries', {
    contact_id: contactId,
    location_id: locationId,
    custom_fields: custom,
  });
  expect(i.status, await i.clone().text()).toBe(201);
  return { contactId, inquiryId: (await i.json()).id as string };
}

let severity: { id: string; urgent: string; routine: string };
let consent: { id: string };
let plainChoice: string;
let freeNote: string;
let heldContact: string;
let retiredChoice: { id: string; old: string; fresh: string };
let archivedChoice: string;
let hiddenNote: string;
let contactField: string;
let severityB: { id: string; urgent: string };

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerInquiryRoutes(server.app, server.pipeline, { clock, registry, permissions, bus } as never);
    },
  });
  A = await makeTenant(t.db, 'Breakdown A', 'AE');
  B = await makeTenant(t.db, 'Breakdown B', 'AE');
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
  const all = [
    ...CONTACTS,
    'retention.manage',
    'retention_hold.view',
    'inquiries.view',
    'inquiries.manage',
    'inquiry_settings.manage',
    'reports.view',
    'health_data.view',
  ];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  managerB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), all);

  const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
  const define = (tenant: Tenant, f: Json) =>
    t.db.withTenant(tenant.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, { entityType: 'inquiry', permission: null, ...f }),
    );
  const sev = await define(A, {
    key: 'severity',
    label: 'Severity',
    type: 'choice',
    permission: 'health_data.view',
    classification: 'health',
    filterable: true,
    options: [{ label: 'Urgent' }, { label: 'Routine' }],
  });
  severity = {
    id: sev.id,
    urgent: sev.options.find((o) => o.label === 'Urgent')?.id as string,
    routine: sev.options.find((o) => o.label === 'Routine')?.id as string,
  };
  consent = {
    id: (await define(A, { key: 'wants_updates', label: 'Wants updates', type: 'boolean', filterable: true }))
      .id,
  };
  plainChoice = (
    await define(A, {
      key: 'plain_choice',
      label: 'Plain',
      type: 'choice',
      filterable: false,
      options: [{ label: 'One' }],
    })
  ).id;
  freeNote = (await define(A, { key: 'free_note', label: 'Free note', type: 'text', filterable: true })).id;
  const sevB = await define(B, {
    key: 'severity',
    label: 'Severity B',
    type: 'choice',
    permission: 'health_data.view',
    classification: 'health',
    filterable: true,
    options: [{ label: 'Urgent' }],
  });
  severityB = { id: sevB.id, urgent: sevB.options[0]?.id as string };
  const rc = await define(A, {
    key: 'channel_pref',
    label: 'Channel',
    type: 'choice',
    filterable: true,
    options: [{ label: 'Old option' }, { label: 'New option' }],
  });
  retiredChoice = {
    id: rc.id,
    old: rc.options.find((o) => o.label === 'Old option')?.id as string,
    fresh: rc.options.find((o) => o.label === 'New option')?.id as string,
  };
  const ac = await define(A, {
    key: 'old_question',
    label: 'Old question',
    type: 'choice',
    filterable: true,
    options: [{ label: 'Yes please' }, { label: 'No thanks' }],
  });
  archivedChoice = ac.id;
  // a text field only health viewers may read, and a Contact field: neither is a breakdown, and neither may be confirmed
  hiddenNote = (
    await define(A, {
      key: 'hidden_note',
      label: 'Hidden note',
      type: 'text',
      permission: 'health_data.view',
      classification: 'health',
      filterable: false,
    })
  ).id;
  contactField = (
    await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'contact',
        permission: null,
        key: 'contact_pref',
        label: 'Contact pref',
        type: 'choice',
        filterable: true,
        options: [{ label: 'Call' }],
      }),
    )
  ).id;

  // first Location: three urgent, two routine, one with no value; second Location: two urgent
  for (let n = 0; n < 3; n++)
    await lead(manager, loc1, { severity: severity.urgent, wants_updates: n === 0 });
  for (let n = 0; n < 2; n++) await lead(manager, loc1, { severity: severity.routine });
  await lead(manager, loc1, {});
  for (let n = 0; n < 2; n++) await lead(manager, loc2, { severity: severity.urgent });
  // an old option, then retired; a field whose leads exist and which is then archived
  await lead(manager, loc1, { channel_pref: retiredChoice.old });
  await lead(manager, loc1, { channel_pref: retiredChoice.old });
  await lead(manager, loc1, { channel_pref: retiredChoice.fresh });
  await t.db.withTenant(A.tenantId, (tx) =>
    updateFieldDefinition(tx, clock, actor, retiredChoice.id, { retireOptionIds: [retiredChoice.old] }),
  );
  const archivedOption = ac.options[0]?.id as string;
  await lead(manager, loc1, { old_question: archivedOption });
  await t.db.withTenant(A.tenantId, (tx) => archiveFieldDefinition(tx, clock, actor, ac.id));
  // the other tenant has leads of its own, with its own severity values
  const locB = B.locationIds[0] as string;
  for (let n = 0; n < 4; n++) await lead(managerB, locB, { severity: severityB.urgent });
  // an urgent lead whose Contact is on a retention hold
  const held = await lead(manager, loc1, { severity: severity.urgent });
  heldContact = held.contactId;
  const hold = await send('POST', manager, `/v1/contacts/${heldContact}/retention-hold`, {
    reason: 'dispute',
    review_on: '2027-06-01',
  });
  expect(hold.status).toBe(201);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const breakdown = async (cookie: string, fieldId: string, range = RANGE): Promise<Json> => {
  const res = await get(cookie, `/v1/reports/breakdown/inquiries?field_id=${fieldId}&${range}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validate('FieldBreakdown', body);
  return body;
};
const countOf = (body: Json, value: string | boolean) =>
  body.data.find((d: Json) => d.value === value)?.count;

describe('GET /v1/reports/breakdown/inquiries', () => {
  it('counts a choice field by option with its label, over the leads in range, and says how many have no value', async () => {
    const r = await breakdown(manager, severity.id);
    expect(r).toMatchObject({
      omitted: false,
      field: { id: severity.id, label: 'Severity', type: 'choice' },
    });
    // a holder sees the held Contact's lead too: 3 + 2 + 1 urgent
    expect(countOf(r, severity.urgent)).toBe(6);
    expect(countOf(r, severity.routine)).toBe(2);
    expect(r.data.find((d: Json) => d.value === severity.urgent)).toMatchObject({
      label: 'Urgent',
      retired: false,
    });
    expect(r.total).toBe(13); // 9 above, three channel leads, one old-question lead
    expect(r.with_value).toBe(8);
    expect(r.not_set).toBe(5);
  });

  it('counts a yes/no field', async () => {
    const r = await breakdown(manager, consent.id);
    expect(r.field.type).toBe('boolean');
    expect(countOf(r, true)).toBe(1);
    expect(countOf(r, false)).toBe(2); // a "no" is a value too
    expect(r.with_value).toBe(3);
  });

  it('leaves out a held Contact for a viewer without retention_hold.view', async () => {
    const noHold = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'health_data.view',
    ]);
    const r = await breakdown(noHold, severity.id);
    expect(countOf(r, severity.urgent)).toBe(5);
    expect(r.total).toBe(12);
  });

  // a holder's count that took in a held Contact's lead is audited: one row, the field and the count, nothing else
  const breakdownAudit = (actorId: string) =>
    t.db.withTenant(A.tenantId, async (tx) => {
      const rows = await sql<{
        action: string;
        entity_type: string | null;
        entity_id: string | null;
        data: Json;
      }>`select action, entity_type, entity_id, data from platform.audit_log
          where actor_id = ${actorId} and action like 'inquiry.held%'`.execute(tx.db);
      return rows.rows;
    });
  const AUDIENCE = [...CONTACTS, 'inquiries.view', 'reports.view', 'health_data.view'];

  it('writes one audit row, codes and the count only, when a holder counts held leads', async () => {
    const holder = await member(A.tenantId, [...AUDIENCE, 'retention_hold.view']);
    const r = await breakdown(holder, severity.id);
    expect(countOf(r, severity.urgent)).toBe(6); // the held Contact's lead is in the count
    const rows = await breakdownAudit(membershipOf(holder));
    expect(rows).toEqual([
      {
        action: 'inquiry.held_breakdown_read',
        entity_type: 'inquiry',
        entity_id: null, // no lead or Contact id
        data: { field_id: severity.id, held_count: 1 },
      },
    ]);
    // a field with no held lead under it still counts the held lead in `not_set`, so it is audited too
    await breakdown(holder, consent.id);
    expect(await breakdownAudit(membershipOf(holder))).toHaveLength(2);
  });

  it('writes no audit row for a viewer without retention_hold.view, whose count leaves held leads out', async () => {
    const noHold = await member(A.tenantId, AUDIENCE);
    await breakdown(noHold, severity.id);
    await breakdown(noHold, consent.id);
    expect(await breakdownAudit(membershipOf(noHold))).toEqual([]);
  });

  it('writes no audit row for a holder whose field is omitted or refused (a row would show a hidden field exists)', async () => {
    // holds retention_hold.view but not health_data.view: the health field and an unknown one are omitted
    const holderBlind = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'retention_hold.view',
    ]);
    expect((await breakdown(holderBlind, severity.id)).omitted).toBe(true);
    expect((await breakdown(holderBlind, uuidv7())).omitted).toBe(true);
    // a holder who may read everything, asking for a field that is not filterable or not a choice: 400, no row
    const holder = await member(A.tenantId, [...AUDIENCE, 'retention_hold.view']);
    for (const id of [plainChoice, freeNote]) {
      expect((await get(holder, `/v1/reports/breakdown/inquiries?field_id=${id}&${RANGE}`)).status).toBe(400);
    }
    expect(await breakdownAudit(membershipOf(holderBlind))).toEqual([]);
    expect(await breakdownAudit(membershipOf(holder))).toEqual([]);
  });

  it('covers only the Locations the viewer may report on and open', async () => {
    // the field is a health field: its permission is the tenant's; the Location rights are for the second Location only
    const loc2Only = await member(A.tenantId, ['health_data.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: membershipOf(loc2Only) },
      ['reports.view', 'inquiries.view', 'contacts.view'],
      loc2,
    );
    const r = await breakdown(loc2Only, severity.id);
    expect(countOf(r, severity.urgent)).toBe(2);
    expect(r.total).toBe(2);
    // reports.view everywhere but inquiries.view at the second Location only: the first Location's leads are not counted
    const mixed = await member(A.tenantId, ['reports.view', 'health_data.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: membershipOf(mixed) },
      ['inquiries.view', 'contacts.view'],
      loc2,
    );
    expect((await breakdown(mixed, severity.id)).total).toBe(2);
  });

  it('a viewer who may report but not open any lead gets counts of nothing, not the leads', async () => {
    const reportsOnly = await member(A.tenantId, [...CONTACTS, 'reports.view', 'health_data.view']);
    const r = await breakdown(reportsOnly, severity.id);
    expect(r).toMatchObject({ omitted: false, total: 0, with_value: 0, not_set: 0, data: [] });
  });

  it('omits a field the viewer cannot read, with exactly the answer of a field that does not exist', async () => {
    const blind = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']); // no health_data.view
    const hidden = await breakdown(blind, severity.id);
    const unknown = await breakdown(blind, uuidv7());
    const malformed = await breakdown(blind, 'not-an-id');
    const strip = (b: Json) => ({ ...b, data_as_of: 'x' });
    expect(hidden.omitted).toBe(true);
    expect(strip(hidden)).toEqual(strip(unknown));
    expect(strip(hidden)).toEqual(strip(malformed));
    expect(JSON.stringify(hidden)).not.toMatch(/Severity|Urgent|Routine/);
  });

  it("another tenant's field answers like an unknown one, and each tenant counts only its own", async () => {
    const before = await breakdown(manager, severity.id);
    expect((await breakdown(managerB, severity.id)).omitted).toBe(true);
    expect((await breakdown(manager, severityB.id)).omitted).toBe(true);
    const b = await breakdown(managerB, severityB.id);
    expect(b).toMatchObject({ omitted: false, total: 4, with_value: 4 });
    expect(countOf(b, severityB.urgent)).toBe(4);
    // B's leads do not move A's counts
    expect(await breakdown(manager, severity.id)).toEqual({ ...before, data_as_of: expect.any(String) });
  });

  it('keeps a retired option under its own label, and still reports an archived field', async () => {
    const r = await breakdown(manager, retiredChoice.id);
    expect(r.data.find((d: Json) => d.value === retiredChoice.old)).toMatchObject({
      label: 'Old option',
      retired: true,
      count: 2,
    });
    expect(r.data.find((d: Json) => d.value === retiredChoice.fresh)).toMatchObject({
      label: 'New option',
      retired: false,
      count: 1,
    });
    const a = await breakdown(manager, archivedChoice);
    expect(a).toMatchObject({ omitted: false, field: { label: 'Old question' }, with_value: 1 });
    expect(a.data[0]).toMatchObject({ label: 'Yes please', count: 1 });
  });

  it('answers omitted, never 400, for a field the viewer cannot read, however it is set up', async () => {
    const blind = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']);
    const unknown = { ...(await breakdown(blind, uuidv7())), data_as_of: 'x' };
    // an unreadable text field that is not filterable, and a Contact's field: both answer like an unknown field
    for (const id of [hiddenNote, contactField]) {
      expect({ ...(await breakdown(blind, id)), data_as_of: 'x' }).toEqual(unknown);
    }
  });

  it('a field permission given only for one Location is not enough (fails closed, like the list filter)', async () => {
    const perLocation = await member(
      A.tenantId,
      ['reports.view', 'inquiries.view', 'health_data.view'],
      loc1,
    );
    expect((await breakdown(perLocation, severity.id)).omitted).toBe(true);
  });

  it('counts only the Locations both rights cover, in either direction', async () => {
    // inquiries.view everywhere, reports.view at the second Location only
    const reverse = await member(A.tenantId, ['inquiries.view', 'contacts.view', 'health_data.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: membershipOf(reverse) },
      ['reports.view'],
      loc2,
    );
    const r = await breakdown(reverse, severity.id);
    expect(r.total).toBe(2);
    expect(countOf(r, severity.urgent)).toBe(2);
  });

  it('refuses a field that is not filterable, a type that is not choice or yes/no, and a bad range', async () => {
    for (const [id, code] of [
      [plainChoice, 'not_filterable'],
      [freeNote, 'unsupported_type'],
    ] as const) {
      const res = await get(manager, `/v1/reports/breakdown/inquiries?field_id=${id}&${RANGE}`);
      const body = await res.json();
      expect({ status: res.status, code: body.code, field: body.errors?.[0]?.code }).toEqual({
        status: 400,
        code: 'bad_request',
        field: code,
      });
    }
    await problem(
      await get(
        manager,
        `/v1/reports/breakdown/inquiries?field_id=${severity.id}&from=2026-11-15&to=2026-11-15`,
      ),
      'bad_request',
    );
  });

  it('one breakdown per user at a time: a second one while the first runs is refused with Retry-After, other users are not', async () => {
    const viewer = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'health_data.view',
    ]);
    const other = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'health_data.view',
    ]);
    const key = `breakdown:${A.tenantId}:${membershipOf(viewer)}`;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // a first breakdown of this user that has not finished: the same lock, held by another connection
    const first = t.db.withTenant(A.tenantId, async (tx) => {
      await sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(
        tx.db,
      );
      locked();
      await held;
    });
    await isLocked;
    try {
      const res = await get(viewer, `/v1/reports/breakdown/inquiries?field_id=${severity.id}&${RANGE}`);
      expect({ status: res.status, retry: res.headers.get('retry-after') }).toEqual({
        status: 429,
        retry: '2',
      });
      expect((await res.json()).code).toBe('rate_limited');
      expect((await breakdown(other, severity.id)).omitted).toBe(false);
    } finally {
      release();
      await first;
    }
    expect((await breakdown(viewer, severity.id)).omitted).toBe(false);
  });

  it('answers 304 to a repeated read while nothing changed, and a new ETag once a count moves', async () => {
    const url = `/v1/reports/breakdown/inquiries?field_id=${severity.id}&${RANGE}`;
    const first = await get(manager, url);
    expect(first.status).toBe(200);
    const tag = first.headers.get('etag') as string;
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    // the validator is a hash: neither the tenant id, the field id nor a count shows in it
    expect(tag).not.toContain(A.tenantId);
    expect(tag).not.toContain(severity.id);
    const again = await fetch(`${api.base}${url}`, { ...withSession(manager, { 'if-none-match': tag }) });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(tag);
    expect(await again.text()).toBe('');
    // a new urgent lead moves the count: the old validator no longer matches
    await lead(manager, loc2, { severity: severity.urgent });
    const moved = await fetch(`${api.base}${url}`, { ...withSession(manager, { 'if-none-match': tag }) });
    expect(moved.status).toBe(200);
    expect(moved.headers.get('etag')).not.toBe(tag);
  });

  it("never answers 304 with another viewer's validator: another Location scope, or another tenant", async () => {
    const url = (field: string) => `/v1/reports/breakdown/inquiries?field_id=${field}&${RANGE}`;
    const loc1Only = await member(A.tenantId, ['health_data.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: membershipOf(loc1Only) },
      ['reports.view', 'inquiries.view', 'contacts.view'],
      loc1,
    );
    const whole = await get(manager, url(severity.id));
    const wholeTag = whole.headers.get('etag') as string;
    const narrow = await fetch(`${api.base}${url(severity.id)}`, {
      ...withSession(loc1Only, { 'if-none-match': wholeTag }),
    });
    expect(narrow.status).toBe(200);
    expect(narrow.headers.get('etag')).not.toBe(wholeTag);
    const narrowBody = await narrow.json();
    expect(narrowBody.total).toBeLessThan((await whole.json()).total);
    // same answer, different tenant: A's blind viewer and B's manager both get `omitted` for A's field, yet B never matches A's
    const blind = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']);
    const blindRes = await get(blind, url(severity.id));
    const blindTag = blindRes.headers.get('etag') as string;
    expect((await blindRes.json()).omitted).toBe(true);
    const otherTenant = await fetch(`${api.base}${url(severity.id)}`, {
      ...withSession(managerB, { 'if-none-match': blindTag }),
    });
    expect(otherTenant.status).toBe(200);
    expect((await otherTenant.json()).omitted).toBe(true);
    expect(otherTenant.headers.get('etag')).not.toBe(blindTag);
    // same tenant, same answer (`omitted`), another Location scope: the scope alone keeps the validators apart
    const blindLoc1 = await member(A.tenantId, CONTACTS);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: membershipOf(blindLoc1) },
      ['reports.view', 'inquiries.view'],
      loc1,
    );
    const scoped = await fetch(`${api.base}${url(severity.id)}`, {
      ...withSession(blindLoc1, { 'if-none-match': blindTag }),
    });
    expect(scoped.status).toBe(200);
    expect((await scoped.json()).omitted).toBe(true);
    expect(scoped.headers.get('etag')).not.toBe(blindTag);
    // and B's manager's own field never matches A's manager's validator of A's field
    const bTag = (await get(managerB, url(severityB.id))).headers.get('etag') as string;
    expect(bTag).not.toBe(wholeTag);
  });

  it('a read stopped at the statement limit answers 503 database_unavailable with Retry-After, not 500', async () => {
    const slow = await startApi(t.db, clock, {
      registry,
      permissions,
      configure: (server) => {
        registerInquiryRoutes(server.app, server.pipeline, {
          clock,
          registry,
          permissions,
          bus,
          breakdownTimeoutMs: 300,
        } as never);
      },
    });
    let letGo!: () => void;
    const until = new Promise<void>((r) => {
      letGo = r;
    });
    let holding!: () => void;
    const held = new Promise<void>((r) => {
      holding = r;
    });
    // the table the count reads is held, so the count cannot finish inside its limit
    const hold = t.db.withTenant(A.tenantId, async ({ db }) => {
      await sql`lock table platform.field_value_index in access exclusive mode`.execute(db);
      holding();
      await until;
    });
    await held;
    try {
      const res = await fetch(
        `${slow.base}/v1/reports/breakdown/inquiries?field_id=${severity.id}&${RANGE}`,
        withSession(manager),
      );
      expect({ status: res.status, retry: res.headers.get('retry-after') }).toEqual({
        status: 503,
        retry: '5',
      });
      expect((await res.json()).code).toBe('database_unavailable');
    } finally {
      letGo();
      await hold;
      await slow.server.app.close(); // not shutdown(): that closes the shared database pools
    }
    expect((await breakdown(manager, severity.id)).omitted).toBe(false);
  });

  it('keeps to the months asked for, and needs reports.view', async () => {
    const june = await breakdown(manager, severity.id, 'from=2026-06-01&to=2026-06-01');
    expect(june).toMatchObject({ omitted: false, total: 0, data: [] });
    const noReports = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'health_data.view']);
    await problem(
      await get(noReports, `/v1/reports/breakdown/inquiries?field_id=${severity.id}&${RANGE}`),
      'forbidden',
    );
    expect(
      (await fetch(`${api.base}/v1/reports/breakdown/inquiries?field_id=${severity.id}&${RANGE}`)).status,
    ).toBe(401);
  });
});

function membershipOf(cookie: string): string {
  return membershipByCookie.get(cookie) as string;
}
