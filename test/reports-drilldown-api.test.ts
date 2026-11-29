// GET /v1/reports/funnel/cells (M7-03; PADR-052, 036; A6 gap a): the Inquiries behind one funnel cell go through the
// same record-level rules as the plain list: the Inquiry's Location scope, the held-Contact check and the field
// projection. A viewer with reports.view but no inquiries.view gets an empty page. Real PostgreSQL over HTTP.
// Synthetic data only.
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
import {
  type InquiryCtx,
  linkAttendee,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { FUNNEL_ACTIVITY, funnelActivityImpl } from '../src/platform/reporting/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let loc1: string;
let loc2: string;
let manager: string;
let managerB: string;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const PERIOD = '2026-11-01';

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

async function memberFull(
  tenantId: string,
  perms: string[],
  locationId?: string,
): Promise<{ cookie: string; membershipId: string }> {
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
    return { cookie: await makeSession(t.db, tenantId, membershipId, api.clock.now(), []), membershipId };
  }
  return { cookie: await makeSession(t.db, tenantId, membershipId, api.clock.now(), perms), membershipId };
}
const member = async (tenantId: string, perms: string[], locationId?: string) =>
  (await memberFull(tenantId, perms, locationId)).cookie;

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
  A = await makeTenant(t.db, 'Drill A', 'AE');
  B = await makeTenant(t.db, 'Drill B', 'IN');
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
  ];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  managerB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), all);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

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
async function lead(cookie: string, locationId: string): Promise<{ contactId: string; inquiryId: string }> {
  const c = await send('POST', cookie, '/v1/contacts', {
    name: `Drill Person ${++seq}`,
    location_id: locationId,
  });
  expect(c.status).toBe(201);
  const contactId = (await c.json()).id as string;
  const i = await send('POST', cookie, '/v1/inquiries', { contact_id: contactId, location_id: locationId });
  expect(i.status).toBe(201);
  return { contactId, inquiryId: (await i.json()).id as string };
}
const cellPath = (locationId: string, step = 'enquiries', extra = '') =>
  `/v1/reports/funnel/cells?location_id=${locationId}&period=${PERIOD}&step=${step}${extra}`;
const cellIds = async (cookie: string, path: string): Promise<string[]> => {
  const res = await get(cookie, path);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text);
  validate('InquiryPage', body);
  return body.data.map((x: Json) => x.id as string);
};

const first: string[] = []; // three enquiries at loc1
let heldInquiry: string;
let heldContact: string;
let otherLocInquiry: string;
let bInquiry: string;

describe('GET /v1/reports/funnel/cells', () => {
  it('lists exactly the Inquiries the cell counts, and the count equals the rollup count', async () => {
    for (let n = 0; n < 3; n++) first.push((await lead(manager, loc1)).inquiryId);
    otherLocInquiry = (await lead(manager, loc2)).inquiryId;
    bInquiry = (await lead(managerB, B.locationIds[0] as string)).inquiryId;
    const ids = await cellIds(manager, cellPath(loc1));
    expect(ids.sort()).toEqual([...first].sort());
    const rolled = await t.db.withTenant(A.tenantId, (tx) =>
      funnelActivityImpl.compute(tx, { period: PERIOD, locationId: loc1, dimension: '' }),
    );
    expect(FUNNEL_ACTIVITY.name).toBe('funnel_activity');
    expect(ids).toHaveLength(Number(rolled.inquiries));
    // the other Location's cell holds only its own
    expect(await cellIds(manager, cellPath(loc2))).toEqual([otherLocInquiry]);
    // a step nobody reached is an empty page, not an error
    expect(await cellIds(manager, cellPath(loc1, 'attended'))).toEqual([]);
  });

  it('leaves out a held Contact for a viewer without retention_hold.view, shows it to a holder', async () => {
    const held = await lead(manager, loc1);
    heldInquiry = held.inquiryId;
    heldContact = held.contactId;
    const hold = await send('POST', manager, `/v1/contacts/${held.contactId}/retention-hold`, {
      reason: 'dispute',
      review_on: '2027-06-01',
    });
    expect(hold.status).toBe(201);
    const noHold = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']);
    const holder = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'retention_hold.view',
    ]);
    const seen = await cellIds(noHold, cellPath(loc1));
    expect(seen).not.toContain(heldInquiry);
    expect(seen.sort()).toEqual([...first].sort());
    expect(await cellIds(holder, cellPath(loc1))).toContain(heldInquiry);
  });

  it('gives an empty page, not the ids, to a viewer with reports.view but no inquiries.view', async () => {
    const reportsOnly = await member(A.tenantId, [...CONTACTS, 'reports.view']);
    expect(await cellIds(reportsOnly, cellPath(loc1))).toEqual([]);
  });

  it("applies the Inquiry's Location scope and the report's Location scope", async () => {
    // reports.view everywhere but inquiries.view only at the second Location: the first Location's cell is empty
    const m = await memberFull(A.tenantId, ['reports.view']);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['inquiries.view', 'contacts.view'],
      loc2,
    );
    const mixed = m.cookie;
    expect(await cellIds(mixed, cellPath(loc1))).toEqual([]);
    expect(await cellIds(mixed, cellPath(loc2))).toEqual([otherLocInquiry]);
    // reports.view at the second Location only: the first Location's cell is refused
    const oneLoc = await member(A.tenantId, ['reports.view', 'inquiries.view', 'contacts.view'], loc2);
    await problem(await get(oneLoc, cellPath(loc1)), 'forbidden');
    expect(await cellIds(oneLoc, cellPath(loc2))).toEqual([otherLocInquiry]);
  });

  it('needs reports.view', async () => {
    const noReports = await member(A.tenantId, [...CONTACTS, 'inquiries.view']);
    await problem(await get(noReports, cellPath(loc1)), 'forbidden');
    expect((await fetch(`${api.base}${cellPath(loc1)}`)).status).toBe(401);
  });

  it('pages through the cell with a cursor and returns every record once', async () => {
    const page1 = await get(manager, cellPath(loc1, 'enquiries', '&limit=2'));
    const b1 = await page1.json();
    validate('InquiryPage', b1);
    expect(b1.data).toHaveLength(2);
    expect(b1.next_cursor).not.toBeNull();
    const b2 = await (
      await get(manager, cellPath(loc1, 'enquiries', `&limit=2&cursor=${b1.next_cursor}`))
    ).json();
    expect(b2.data).toHaveLength(2); // four candidates in all: three plus the held one (the manager holds retention_hold.view)
    expect(b2.next_cursor).toBeNull();
    const all = [...b1.data, ...b2.data].map((x: Json) => x.id as string);
    expect(new Set(all).size).toBe(4);
    expect(all.sort()).toEqual([...first, heldInquiry].sort());
  });

  it('never carries revenue', async () => {
    const text = await (await get(manager, cellPath(loc1))).text();
    expect(text).not.toMatch(/revenue|amount_minor|invoice/i);
  });

  it('refuses a malformed query with 400', async () => {
    await problem(
      await get(manager, `/v1/reports/funnel/cells?location_id=${loc1}&period=2026-11-15&step=enquiries`),
      'bad_request',
    );
    await problem(
      await get(manager, `/v1/reports/funnel/cells?location_id=not-an-id&period=${PERIOD}&step=enquiries`),
      'bad_request',
    );
    await problem(
      await get(manager, `/v1/reports/funnel/cells?location_id=${loc1}&period=${PERIOD}&step=revenue`),
      'bad_request',
    );
    await problem(await get(manager, cellPath(loc1, 'enquiries', '&cursor=zzz')), 'bad_request');
  });

  it("another tenant's Location answers empty, and each tenant sees only its own", async () => {
    // B asks for A's Location: nothing, exactly like a Location with no Inquiries
    expect(await cellIds(managerB, cellPath(loc1))).toEqual([]);
    expect(await cellIds(managerB, cellPath(B.locationIds[0] as string))).toEqual([bInquiry]);
    expect(await cellIds(manager, cellPath(B.locationIds[0] as string))).toEqual([]);
  });
});

// ---- the paging cursor never carries a record the viewer may not see (isolation audit, M7-03) ---------------------

const heldReads = async (ids: string[]) =>
  (
    await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.audit_log
        where action = 'inquiry.held_read' and entity_id = any(${ids}::uuid[])`.execute(tx.db),
    )
  ).rows[0]?.n ?? 0;

/** Every page of a cell at `limit` 1: the shown ids and every cursor, decoded. */
async function walk(cookie: string, path: string): Promise<{ shown: string[]; cursors: string[] }> {
  const shown: string[] = [];
  const cursors: string[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < 40; n++) {
    const res = await get(cookie, `${path}&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    shown.push(...body.data.map((x: Json) => x.id as string));
    cursor = body.next_cursor;
    if (!cursor) return { shown, cursors };
    cursors.push(Buffer.from(cursor, 'base64url').toString('utf8'));
  }
  throw new Error('the cell did not end');
}

describe('the cursor and the page size leak nothing', () => {
  it('a viewer with reports.view only gets no ids at all: empty data and no cursor, at limit 1', async () => {
    const reportsOnly = await member(A.tenantId, [...CONTACTS, 'reports.view']);
    const res = await get(reportsOnly, cellPath(loc1, 'enquiries', '&limit=1'));
    expect(await res.json()).toMatchObject({ data: [], next_cursor: null });
  });

  it("an Inquiry in another Location that was booked at this cell's Location is a candidate, never shown, never in a cursor", async () => {
    // the cell's Location is the first booking's Location: an Inquiry of the second Location booked at the first lands there
    const cross = await lead(manager, loc2);
    await t.db.withTenant(A.tenantId, async (tx) => {
      const res = (
        await tx.db
          .insertInto('platform.bookable_resource')
          .values({ location_id: loc1, name: 'Chair 1' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      const service = (
        await tx.db
          .insertInto('platform.booking_service')
          .values({ name: 'Check-up', duration_minutes: 30 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      const admin = { kind: 'membership' as const, id: A.adminMembershipId as string };
      const access = createAccess({ tx, catalogue: permissions, actor: admin, clock });
      const b = await createBooking(
        tx,
        { clock, access, events: { bus, origin: 'user', correlationId: uuidv7() } },
        {
          locationId: loc1,
          serviceId: service,
          startsAt: new Date('2026-11-10T08:00:00Z'),
          resourceIds: [res],
          contactIds: [cross.contactId],
        },
      );
      const att = await tx.db
        .selectFrom('platform.booking_attendee')
        .select('id')
        .where('booking_id', '=', b.id)
        .executeTakeFirstOrThrow();
      await linkAttendee(
        {
          tx,
          clock,
          registry,
          bus,
          actor: { actorType: 'membership', actorId: uuidv7(), correlationId: uuidv7() },
          origin: 'user',
        } as unknown as InquiryCtx,
        cross.inquiryId,
        { bookingAttendeeId: att.id, method: 'exact' },
      );
    });
    // the cross-Location Inquiry now counts in the first Location's "booked" cell (view: first booking's Location)
    const mgr = await cellIds(manager, cellPath(loc1, 'booked'));
    expect(mgr).toContain(cross.inquiryId);
    // a viewer scoped to the first Location: the Inquiry is not theirs, so it is not shown and not in any cursor
    const scopedToOne = await member(A.tenantId, ['reports.view', 'inquiries.view', 'contacts.view'], loc1);
    const { shown, cursors } = await walk(scopedToOne, cellPath(loc1, 'booked'));
    expect(shown).not.toContain(cross.inquiryId);
    expect(cursors).not.toContain(cross.inquiryId);
    // the enquiries cell of the first Location is unchanged for them and pages cleanly with every cursor a shown id
    const enq = await walk(scopedToOne, cellPath(loc1));
    expect(enq.shown.sort()).toEqual([...first].sort()); // the held one is left out for a viewer without the hold right
    for (const c of enq.cursors) expect(enq.shown).toContain(c);
  });

  it('a held Contact is never in a cursor of a viewer who may not see it', async () => {
    const noHold = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']);
    const { shown, cursors } = await walk(noHold, cellPath(loc1));
    expect(shown).not.toContain(heldInquiry);
    expect(cursors).not.toContain(heldInquiry);
  });
});

describe('the field projection and the audit of a held read', () => {
  it('omits a custom field the viewer may not read, and shows it to one who may', async () => {
    const def = await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        permissions,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'severity',
          label: 'Severity',
          type: 'choice',
          permission: 'health_data.view',
          classification: 'health',
          filterable: true,
          options: [{ label: 'Urgent' }, { label: 'Routine' }],
        },
      ),
    );
    const urgent = def.options.find((o) => o.label === 'Urgent')?.id as string;
    const writer = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'inquiries.manage',
      'health_data.view',
    ]);
    const c = await send('POST', manager, '/v1/contacts', { name: 'Drill Field Person', location_id: loc1 });
    const contactId = (await c.json()).id as string;
    const created = await send('POST', writer, '/v1/inquiries', {
      contact_id: contactId,
      location_id: loc1,
      custom_fields: { severity: urgent },
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).id as string;
    const blind = await (await get(manager, cellPath(loc1))).json();
    const blindRow = blind.data.find((x: Json) => x.id === id);
    expect(blindRow).toBeDefined();
    expect(JSON.stringify(blindRow.custom_fields)).not.toContain('severity');
    const seer = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'health_data.view',
    ]);
    const seen = (await (await get(seer, cellPath(loc1))).json()).data.find((x: Json) => x.id === id);
    expect(seen.custom_fields).toMatchObject({ severity: urgent });
  });

  it('writes an audit row when a holder is shown a held Inquiry, and none for a viewer who is not', async () => {
    const before = await heldReads([heldContact]);
    const noHold = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'reports.view']);
    await cellIds(noHold, cellPath(loc1));
    expect(await heldReads([heldContact])).toBe(before); // nothing shown, nothing audited
    const holder = await member(A.tenantId, [
      ...CONTACTS,
      'inquiries.view',
      'reports.view',
      'retention_hold.view',
    ]);
    expect(await cellIds(holder, cellPath(loc1))).toContain(heldInquiry);
    const afterHolder = await heldReads([heldContact]);
    expect(afterHolder).toBeGreaterThan(before);
    const audited = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{
        data: Json;
      }>`select data from platform.audit_log where action = 'inquiry.held_read' and entity_id is not null`.execute(
        tx.db,
      ),
    );
    expect(JSON.stringify(audited.rows)).not.toMatch(/Drill Person/); // ids and counts only
  });
});
