// Unite attention queue and booking sync state over HTTP on real PostgreSQL (M3-13 backend; PADR-046, 047, 013).
//  - GET /v1/integrations/unite/attention: the clinic's queue, newest first, filters (state, kind, location_id), cursor
//    paging; `integrations.view`. Items carry ids and codes only (no name, no PIN, no free text).
//  - POST /v1/integrations/unite/attention/{id}/resolve: `integrations.manage`, Idempotency-Key. `dismissed` fits every
//    open item; `confirmed_gone` (missing, needs_attention) cancels the CRM booking (reason
//    `cancelled_in_external_system`, a booking.cancelled event of origin user); `linked` (possible_rebooking) links the
//    rebooking and, when the cancelled attendee is linked to exactly one open Inquiry of the same Contact, links the new
//    attendee to it (`staff_confirmed`). A resolution that does not fit the kind: 400 `resolution_not_allowed`. Unknown,
//    malformed, already resolved and another tenant's ids: the same 404 (status, headers, body).
//  - `sync_state` on booking reads: in_sync, waiting_for_unite, needs_attention, missing_in_external; null for a
//    booking with no external link (a Scheduling booking).
// Synthetic data only.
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
  linkAttendee,
} from '../src/modules/inquiry/index.ts';
import { openAttention } from '../src/modules/integration/attention.ts';
import {
  registerIntegrationPermissions,
  registerIntegrationRoutes,
  registerUniteKinds,
} from '../src/modules/integration/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { SyncAttentionItemTable } from '../src/platform/db/schema.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { requestExternalWrite } from '../src/platform/unite/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Kind = SyncAttentionItemTable['kind'];
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let admin: string; // tenant A: integrations + bookings, tenant-wide
let viewer: string; // tenant A: integrations.view only
let nobody: string; // tenant A: no integration permission
let adminB: string;
let locA: string;
let locA2: string;
let locB: string;
let connA: string;
let connB: string;
const clock = new TestClock('2026-11-14T08:00:00Z');
const registry = new WorkRegistry();
const secrets = new InMemorySecretStore();
const permissions = registerIntegrationPermissions(registerSchedulingPermissions(platformPermissions()));
const ADMIN = [
  'integrations.view',
  'integrations.manage',
  'scheduling.view',
  'scheduling.manage',
  'bookings.view',
  'bookings.manage',
  'locations.view',
];
const Q = '/v1/integrations/unite/attention';
const PERSON = 'Zorvath Quillane'; // synthetic; must never appear in a queue answer
const PIN = 'PIN-77031';
const ITEM_KEYS = [
  'appointment_id',
  'booking_id',
  'connection_id',
  'created_at',
  'due_at',
  'id',
  'kind',
  'location_id',
  'related_booking_id',
  'resolution',
  'resolved_at',
  'state',
  'version',
];

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
}
const actor = () => ({ actorType: 'membership' as const, actorId: uuidv7(), correlationId: uuidv7() });
const cctx = (tx: ContactCtx['tx']): InquiryCtx => ({
  tx,
  clock,
  registry,
  actor: actor(),
  origin: 'user',
  bus: new EventBus(registry, clock),
});

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registerUniteKinds(registry, { clock, bus: new EventBus(registry, clock) });
  const configure = (server: ApiServer) => {
    const bus = new EventBus(registry, clock);
    registerSchedulingRoutes(server.app, server.pipeline, { clock, registry, permissions, bus });
    registerIntegrationRoutes(server.app, server.pipeline, { clock, registry, secrets, bus });
  };
  api = await startApi(t.db, clock, { registry, permissions, configure });
  A = await makeTenant(t.db, 'Queue A', 'AE');
  B = await makeTenant(t.db, 'Queue B', 'IN');
  locA = A.locationIds[0] as string;
  locB = B.locationIds[0] as string;
  locA2 = await t.db.withTenant(A.tenantId, ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: 'Queue A second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  admin = await caller(A.tenantId, ADMIN, 'admin');
  viewer = await caller(A.tenantId, ['integrations.view', 'bookings.view'], 'viewer');
  nobody = await caller(A.tenantId, ['locations.view', 'bookings.view'], 'nobody');
  adminB = await caller(B.tenantId, ADMIN, 'adminb');
  connA = await newConnection(admin);
  connB = await newConnection(adminB);
  for (const tn of [A, B]) await t.db.withTenant(tn.tenantId, (tx) => ensureInquirySetup(cctx(tx)));
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const req = (method: string, cookie: string, path: string, body?: unknown, key: string = uuidv7()) =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': key }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => req('GET', cookie, path);
const resolve = (cookie: string, id: string, resolution: unknown, key?: string) =>
  req('POST', cookie, `${Q}/${id}/resolve`, { resolution }, key);

const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
const refused = (c: Captured, code: string) => {
  const body = problem(c, 'bad_request');
  expect((body.errors ?? []).map((e) => e.code)).toContain(code);
};

async function newConnection(cookie: string): Promise<string> {
  const n = ++seq;
  const c = await req('POST', cookie, '/v1/integrations/unite/connections', {
    name: `Queue link ${n}`,
    environment: 'sandbox',
    app_id: `zqi-q-${n}`,
    app_key: `zqk-q-${n}-xxxxxxxx`,
  });
  return ok(c, 201).id;
}

async function contactOf(tn: Tenant, loc: string): Promise<string> {
  return t.db.withTenant(tn.tenantId, (tx) =>
    createContact(
      { tx, clock, registry, actor: actor(), origin: 'user' },
      { name: PERSON, locationId: loc },
    ).then((c) => c.id),
  );
}

interface UB {
  bookingId: string;
  attendeeId: string;
  appointmentId: string;
}
/** A Unite-linked booking with one attendee (the Contact), as the sync would have written it. */
async function uniteBooking(
  tn: Tenant,
  conn: string,
  loc: string,
  contactId: string,
  status: 'booked' | 'cancelled' = 'booked',
): Promise<UB> {
  const appointmentId = `appt-${++seq}`;
  return t.db.withTenant(tn.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${seq}`, duration_minutes: 30, updated_at: clock.now() })
      .returning('id')
      .executeTakeFirstOrThrow();
    const start = new Date(clock.now().getTime() + 3 * 86_400_000 + seq * 3_600_000);
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: loc,
        service_id: svc.id,
        starts_at: start,
        ends_at: new Date(start.getTime() + 30 * 60_000),
        capacity: 1,
        status,
        ...(status === 'cancelled' ? { cancel_reason: 'cancelled_in_external_system' } : {}),
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const at = await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: status === 'cancelled' ? 'cancelled' : 'booked',
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.booking_external_link')
      .values({
        booking_id: b.id,
        unite_connection_id: conn,
        clinic_id: 'CL-1',
        appointment_id: appointmentId,
        raw_start: '2026-11-20 10:00',
        raw_end: '2026-11-20 10:30',
        raw_status: status === 'cancelled' ? 'CVI' : 'AAC',
        fingerprint: `fp-${seq}`,
      })
      .execute();
    return { bookingId: b.id, attendeeId: at.id, appointmentId };
  });
}

/** A Scheduling booking (no external link). */
async function schedulingBooking(tn: Tenant, loc: string): Promise<string> {
  return t.db.withTenant(tn.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Clean ${++seq}`, duration_minutes: 30, updated_at: clock.now() })
      .returning('id')
      .executeTakeFirstOrThrow();
    const start = new Date(clock.now().getTime() + 4 * 86_400_000 + seq * 3_600_000);
    return db
      .insertInto('platform.booking')
      .values({
        location_id: loc,
        service_id: svc.id,
        starts_at: start,
        ends_at: new Date(start.getTime() + 30 * 60_000),
        capacity: 1,
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id);
  });
}

async function item(
  tn: Tenant,
  conn: string,
  loc: string,
  kind: Kind,
  ub: Partial<UB> & { appointmentId?: string },
  relatedBookingId?: string,
): Promise<string> {
  const id = await t.db.withTenant(tn.tenantId, (tx) =>
    openAttention(
      tx,
      { clock, registry },
      {
        connectionId: conn,
        locationId: loc,
        kind,
        appointmentId: ub.appointmentId ?? `appt-${++seq}`,
        bookingId: ub.bookingId,
        relatedBookingId,
        dueAt: new Date(clock.now().getTime() + 3_600_000),
      },
    ),
  );
  expect(id).not.toBeNull();
  return id as string;
}

const bookingRow = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.booking')
      .select(['status', 'cancel_reason', 'rebooked_booking_id', 'version'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const eventsOf = (tn: Tenant, entityId: string) =>
  t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.business_event')
      .select(['type', 'origin'])
      .where('entity_id', '=', entityId)
      .orderBy('id')
      .execute(),
  );
const changesOf = (tn: Tenant, entityId: string) =>
  t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.change_entry')
      .select(['entity_type', 'op', 'origin'])
      .where('entity_id', '=', entityId)
      .orderBy('id')
      .execute(),
  );
const auditsOf = (tn: Tenant, entityId: string) =>
  t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .select(['action', 'actor_type', 'data'])
      .where('entity_id', '=', entityId)
      .orderBy('id')
      .execute(),
  );
const itemRow = (tn: Tenant, id: string) =>
  t.db.withTenant(tn.tenantId, ({ db }) =>
    db
      .selectFrom('platform.sync_attention_item')
      .select(['state', 'resolution', 'version'])
      .where('id', '=', id)
      .executeTakeFirst(),
  );

describe('the queue list', () => {
  it('newest first, filtered by state, kind and Location, paged by cursor; ids and codes only', async () => {
    const who = await contactOf(A, locA2);
    const made: string[] = [];
    for (const kind of ['missing', 'needs_attention', 'unknown_status', 'missing'] as Kind[]) {
      const ub = await uniteBooking(A, connA, locA2, who);
      made.push(await item(A, connA, locA2, kind, ub));
      clock.advance(60_000);
    }
    const newest = [...made].reverse();
    const all = ok(await get(viewer, `${Q}?location_id=${locA2}`), 200);
    validate('UniteAttentionPage', all);
    expect(all.data.map((i: Json) => i.id)).toEqual(newest);
    expect(all.next_cursor).toBeNull();
    for (const i of all.data) {
      expect(Object.keys(i).sort()).toEqual(ITEM_KEYS);
      expect(i).toMatchObject({ state: 'open', resolution: null, connection_id: connA, location_id: locA2 });
    }
    // no name, no PIN, no free text in the answer
    expect(JSON.stringify(all)).not.toContain(PERSON);
    expect(JSON.stringify(all)).not.toContain(PIN);

    const missing = ok(await get(viewer, `${Q}?location_id=${locA2}&kind=missing`), 200);
    expect(missing.data.map((i: Json) => i.id)).toEqual([made[3], made[0]]);

    // paging: 2 + 2, the second page has no next cursor
    const p1 = ok(await get(viewer, `${Q}?location_id=${locA2}&limit=2`), 200);
    expect(p1.data.map((i: Json) => i.id)).toEqual(newest.slice(0, 2));
    expect(p1.next_cursor).toEqual(expect.any(String));
    const p2 = ok(await get(viewer, `${Q}?location_id=${locA2}&limit=2&cursor=${p1.next_cursor}`), 200);
    expect(p2.data.map((i: Json) => i.id)).toEqual(newest.slice(2, 4));
    expect(p2.next_cursor).toBeNull();

    // state filter: resolve one, it leaves the open list and appears in the resolved one
    ok(await resolve(admin, made[1] as string, 'dismissed'), 200);
    const open = ok(await get(viewer, `${Q}?location_id=${locA2}&state=open`), 200);
    expect(open.data.map((i: Json) => i.id)).not.toContain(made[1]);
    const done = ok(await get(viewer, `${Q}?location_id=${locA2}&state=resolved`), 200);
    expect(done.data.map((i: Json) => i.id)).toEqual([made[1]]);
    expect(done.data[0]).toMatchObject({ state: 'resolved', resolution: 'dismissed', version: 2 });
    expect(done.data[0].resolved_at).toEqual(expect.any(String));
  });

  it('an item a quiet poll after a restore opened says so, in the list and when it is resolved; another item does not have the field', async () => {
    const id = await t.db.withTenant(A.tenantId, (tx) =>
      openAttention(
        tx,
        { clock, registry },
        {
          connectionId: connA,
          locationId: locA2,
          kind: 'operation_conflict',
          appointmentId: `appt-${++seq}`,
        },
        uuidv7(),
        'new',
      ),
    );
    const all = ok(await get(viewer, `${Q}?location_id=${locA2}`), 200).data as Json[];
    validate('UniteAttentionItem', all[0]);
    expect(all.find((i) => i.id === id)?.after_restore).toBe('new');
    expect(all.filter((i) => i.id !== id).every((i) => !('after_restore' in i))).toBe(true);
    expect(ok(await resolve(admin, id as string, 'dismissed'), 200).after_restore).toBe('new');
  });

  it('an open conflict that a quiet poll meets, and the other way round, says both; saying it again writes nothing', async () => {
    const poll = (appointmentId: string, what?: 'new' | 'changed') =>
      t.db.withTenant(A.tenantId, (tx) =>
        openAttention(
          tx,
          { clock, registry },
          { connectionId: connA, locationId: locA2, kind: 'operation_conflict', appointmentId },
          uuidv7(),
          what,
        ),
      );
    const [one, two] = [`appt-${++seq}`, `appt-${++seq}`];
    const first = await poll(one);
    const second = await poll(two, 'new');
    expect([await poll(one, 'changed'), await poll(two)]).toEqual([null, null]);
    await poll(one, 'changed');
    await poll(one);
    await poll(two);
    const all = ok(await get(viewer, `${Q}?location_id=${locA2}`), 200).data as Json[];
    const seen = (id: string | null) => all.find((i) => i.id === id);
    expect(seen(first)).toMatchObject({ after_restore: 'conflict_changed', state: 'open', version: 2 });
    expect(seen(second)).toMatchObject({ after_restore: 'conflict_new', state: 'open', version: 2 });
    validate('UniteAttentionItem', seen(first));
  });

  it('a bad cursor, kind or location id is 400', async () => {
    refused(await get(viewer, `${Q}?cursor=bm90LWEtY3Vyc29y`), 'invalid');
    problem(await get(viewer, `${Q}?kind=nonsense`), 'bad_request');
    problem(await get(viewer, `${Q}?location_id=not-an-id`), 'bad_request');
  });

  it('403 without integrations.view', async () => {
    problem(await get(nobody, Q), 'forbidden');
  });

  it("tenant B sees only its own items; filtering by tenant A's Location returns nothing", async () => {
    const who = await contactOf(A, locA);
    const a = await item(A, connA, locA, 'missing', await uniteBooking(A, connA, locA, who));
    const whoB = await contactOf(B, locB);
    const b = await item(B, connB, locB, 'missing', await uniteBooking(B, connB, locB, whoB));
    const listB = ok(await get(adminB, `${Q}?limit=200`), 200);
    const ids = listB.data.map((i: Json) => i.id);
    expect(ids).toContain(b);
    expect(ids).not.toContain(a);
    expect(listB.data.every((i: Json) => i.connection_id === connB)).toBe(true);
    const foreignLoc = ok(await get(adminB, `${Q}?location_id=${locA}`), 200);
    expect(foreignLoc.data).toEqual([]);
  });
});

describe('resolve', () => {
  it('403 without integrations.manage (a viewer); nothing changes', async () => {
    const who = await contactOf(A, locA);
    const id = await item(A, connA, locA, 'missing', await uniteBooking(A, connA, locA, who));
    problem(await resolve(viewer, id, 'dismissed'), 'forbidden');
    expect(await itemRow(A, id)).toMatchObject({ state: 'open', version: 1 });
  });

  it('dismissed: the item is resolved, a change entry (origin user) and an audit row; the booking is untouched', async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const id = await item(A, connA, locA, 'unknown_status', ub);
    const body = ok(await resolve(admin, id, 'dismissed'), 200);
    validate('UniteAttentionItem', body);
    expect(Object.keys(body).sort()).toEqual(ITEM_KEYS);
    expect(body).toMatchObject({ id, state: 'resolved', resolution: 'dismissed', version: 2 });
    expect(JSON.stringify(body)).not.toContain(PERSON);
    expect(await bookingRow(A, ub.bookingId)).toMatchObject({ status: 'booked', version: 1 });
    expect(await changesOf(A, id)).toEqual([
      { entity_type: 'sync_attention_item', op: 'created', origin: 'sync' },
      { entity_type: 'sync_attention_item', op: 'updated', origin: 'user' },
    ]);
    const audits = await auditsOf(A, id);
    expect(audits.at(-1)).toEqual({
      action: 'unite.sync.attention.resolved',
      actor_type: 'membership',
      data: { kind: 'unknown_status', resolution: 'dismissed' },
    });
  });

  it('confirmed_gone on a missing item cancels the booking (external reason, booking.cancelled of origin user)', async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const id = await item(A, connA, locA, 'missing', ub);
    // the same appointment's needs-attention item ends with it
    const sibling = await item(A, connA, locA, 'needs_attention', ub);
    const body = ok(await resolve(admin, id, 'confirmed_gone'), 200);
    expect(body).toMatchObject({ state: 'resolved', resolution: 'confirmed_gone' });
    expect(await bookingRow(A, ub.bookingId)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'cancelled_in_external_system',
      version: 2,
    });
    expect(await eventsOf(A, ub.bookingId)).toEqual([{ type: 'booking.cancelled', origin: 'user' }]);
    expect(await changesOf(A, ub.bookingId)).toEqual([
      { entity_type: 'booking', op: 'updated', origin: 'user' },
    ]);
    expect(await itemRow(A, sibling)).toMatchObject({ state: 'resolved', resolution: 'confirmed_gone' });
    const att = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('status')
        .where('id', '=', ub.attendeeId)
        .executeTakeFirst(),
    );
    expect(att?.status).toBe('cancelled');
  });

  it('confirmed_gone on needs_attention for a booking that is already cancelled only resolves the item', async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who, 'cancelled');
    const id = await item(A, connA, locA, 'needs_attention', ub);
    ok(await resolve(admin, id, 'confirmed_gone'), 200);
    expect(await bookingRow(A, ub.bookingId)).toMatchObject({ status: 'cancelled', version: 1 });
    expect(await eventsOf(A, ub.bookingId)).toEqual([]);
  });

  it('linked on a possible rebooking links the two bookings; the one open Inquiry follows (staff_confirmed)', async () => {
    const who = await contactOf(A, locA);
    const old = await uniteBooking(A, connA, locA, who, 'cancelled');
    const neu = await uniteBooking(A, connA, locA, who);
    const inquiry = await t.db.withTenant(A.tenantId, async (tx) => {
      const inq = await createInquiry(cctx(tx), { contactId: who, locationId: locA });
      await linkAttendee(cctx(tx), inq.id, { bookingAttendeeId: old.attendeeId, method: 'exact' });
      return inq.id;
    });
    const id = await item(A, connA, locA, 'possible_rebooking', neu, old.bookingId);
    const body = ok(await resolve(admin, id, 'linked'), 200);
    expect(body).toMatchObject({
      state: 'resolved',
      resolution: 'linked',
      booking_id: neu.bookingId,
      related_booking_id: old.bookingId,
    });
    expect(await bookingRow(A, old.bookingId)).toMatchObject({
      rebooked_booking_id: neu.bookingId,
      cancel_reason: 'rebooked',
    });
    expect(await eventsOf(A, old.bookingId)).toEqual([{ type: 'booking.rebooked', origin: 'user' }]);
    expect(await changesOf(A, old.bookingId)).toEqual([
      { entity_type: 'booking', op: 'updated', origin: 'user' },
    ]);
    const links = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('inquiry.attendee_link')
        .select(['booking_attendee_id', 'method'])
        .where('inquiry_id', '=', inquiry)
        .orderBy('linked_at')
        .execute(),
    );
    expect(links).toEqual([
      { booking_attendee_id: old.attendeeId, method: 'exact' },
      { booking_attendee_id: neu.attendeeId, method: 'staff_confirmed' },
    ]);
  });

  it('linked with no open Inquiry, or another Contact on the new booking: the rebooking alone is linked', async () => {
    const who = await contactOf(A, locA);
    const other = await contactOf(A, locA);
    const old = await uniteBooking(A, connA, locA, who, 'cancelled');
    const neu = await uniteBooking(A, connA, locA, other);
    const inquiry = await t.db.withTenant(A.tenantId, async (tx) => {
      const inq = await createInquiry(cctx(tx), { contactId: who, locationId: locA });
      await linkAttendee(cctx(tx), inq.id, { bookingAttendeeId: old.attendeeId, method: 'exact' });
      return inq.id;
    });
    const id = await item(A, connA, locA, 'possible_rebooking', neu, old.bookingId);
    ok(await resolve(admin, id, 'linked'), 200);
    expect((await bookingRow(A, old.bookingId)).rebooked_booking_id).toBe(neu.bookingId);
    const links = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('inquiry.attendee_link')
        .select('booking_attendee_id')
        .where('inquiry_id', '=', inquiry)
        .execute(),
    );
    expect(links.map((l) => l.booking_attendee_id)).toEqual([old.attendeeId]);
  });

  it('a resolution that does not fit the kind is 400 resolution_not_allowed; nothing changes', async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const missing = await item(A, connA, locA, 'missing', ub);
    refused(await resolve(admin, missing, 'linked'), 'resolution_not_allowed');
    const old = await uniteBooking(A, connA, locA, who, 'cancelled');
    const neu = await uniteBooking(A, connA, locA, who);
    const rebook = await item(A, connA, locA, 'possible_rebooking', neu, old.bookingId);
    refused(await resolve(admin, rebook, 'confirmed_gone'), 'resolution_not_allowed');
    const unknown = await item(A, connA, locA, 'unknown_status', ub);
    refused(await resolve(admin, unknown, 'confirmed_gone'), 'resolution_not_allowed');
    refused(await resolve(admin, unknown, 'linked'), 'resolution_not_allowed');
    // values a person may not choose are refused by the schema
    for (const v of ['restored', 'retried', 'nonsense'])
      problem(await resolve(admin, unknown, v), 'bad_request');
    for (const i of [missing, rebook, unknown])
      expect(await itemRow(A, i)).toMatchObject({ state: 'open', version: 1 });
    expect(await bookingRow(A, ub.bookingId)).toMatchObject({ status: 'booked', version: 1 });
    expect((await bookingRow(A, old.bookingId)).rebooked_booking_id).toBeNull();
    expect(await bookingRow(A, neu.bookingId)).toMatchObject({ status: 'booked', version: 1 });
  });

  it('an Idempotency-Key replay answers the same; a new key on the resolved item is 404', async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const id = await item(A, connA, locA, 'missing', ub);
    const key = uuidv7();
    const first = await resolve(admin, id, 'confirmed_gone', key);
    const again = await resolve(admin, id, 'confirmed_gone', key);
    expect(again.status).toBe(first.status);
    expect(again.body).toBe(first.body);
    expect(new Map(again.headers).get('idempotent-replayed')).toBe('true');
    expect(await eventsOf(A, ub.bookingId)).toEqual([{ type: 'booking.cancelled', origin: 'user' }]);
    problem(await resolve(admin, id, 'confirmed_gone'), 'not_found');
  });
});

describe('isolation: resolved, unknown, malformed and another tenant answer the same 404', () => {
  it("tenant B resolving tenant A's item; a resolved, unknown and malformed id; B's own item is the control", async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const foreignId = await item(A, connA, locA, 'missing', ub);
    const resolvedId = await item(A, connA, locA, 'unknown_status', { appointmentId: `appt-${++seq}` });
    ok(await resolve(admin, resolvedId, 'dismissed'), 200);

    const unknownB = await resolve(adminB, uuidv7(), 'dismissed');
    expect(unknownB.status).toBe(404);
    const foreign = await resolve(adminB, foreignId, 'confirmed_gone');
    const malformed = await resolve(adminB, 'not-an-id', 'dismissed');
    expect(foreign.status, foreign.body).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknownB));
    expect(stable(malformed)).toEqual(stable(unknownB));
    expect(foreign.body).not.toContain(foreignId);
    expect(foreign.body).not.toContain(A.tenantId);
    // the owner tenant: an already resolved item is the same 404 as an unknown one
    const unknownA = await resolve(admin, uuidv7(), 'dismissed');
    const resolvedA = await resolve(admin, resolvedId, 'dismissed');
    expect(stable(resolvedA)).toEqual(stable(unknownA));
    expect(stable(unknownA)).toEqual(stable(unknownB));
    // nothing of tenant A's moved
    expect(await itemRow(A, foreignId)).toMatchObject({ state: 'open', version: 1 });
    expect(await bookingRow(A, ub.bookingId)).toMatchObject({ status: 'booked', version: 1 });
    // control: tenant B's own open item resolves
    const whoB = await contactOf(B, locB);
    const own = await item(B, connB, locB, 'missing', await uniteBooking(B, connB, locB, whoB));
    ok(await resolve(adminB, own, 'dismissed'), 200);
    // and the owner can still act on its item
    ok(await resolve(admin, foreignId, 'dismissed'), 200);
  });
});

describe('sync_state on booking reads', () => {
  const syncOf = async (id: string) => ok(await get(admin, `/v1/bookings/${id}`), 200).sync_state;

  it('in_sync, waiting_for_unite, needs_attention, missing_in_external; null for a Scheduling booking', async () => {
    const who = await contactOf(A, locA);
    const inSync = await uniteBooking(A, connA, locA, who);
    const waiting = await uniteBooking(A, connA, locA, who);
    const attention = await uniteBooking(A, connA, locA, who);
    const missing = await uniteBooking(A, connA, locA, who);
    const plain = await schedulingBooking(A, locA);

    await t.db.withTenant(A.tenantId, (tx) =>
      requestExternalWrite(tx, registry, clock, {
        connectionId: connA,
        bookingId: waiting.bookingId,
        appointmentKey: waiting.appointmentId,
        kind: 'status_update',
        change: { status_code: 'AAC' },
      }),
    );
    await item(A, connA, locA, 'needs_attention', attention);
    const pg = await t.raw('postgres');
    await pg.query(
      `update platform.booking_external_link set sync_state = 'missing_in_external' where booking_id = $1`,
      [missing.bookingId],
    );

    const detail = ok(await get(admin, `/v1/bookings/${inSync.bookingId}`), 200);
    validate('BookingDetail', detail);
    expect(detail.sync_state).toBe('in_sync');
    expect(await syncOf(waiting.bookingId)).toBe('waiting_for_unite');
    expect(await syncOf(attention.bookingId)).toBe('needs_attention');
    expect(await syncOf(missing.bookingId)).toBe('missing_in_external');
    const plainDetail = ok(await get(admin, `/v1/bookings/${plain}`), 200);
    expect(plainDetail).toHaveProperty('sync_state', null);

    // the list (the calendar read) carries the same states in one batched read
    const from = new Date(clock.now().getTime()).toISOString();
    const to = new Date(clock.now().getTime() + 30 * 86_400_000).toISOString();
    const page = ok(
      await get(admin, `/v1/bookings?location_id=${locA}&from=${from}&to=${to}&limit=200`),
      200,
    );
    validate('BookingPage', page);
    const byId = new Map(page.data.map((b: Json) => [b.id, b.sync_state]));
    expect(byId.get(inSync.bookingId)).toBe('in_sync');
    expect(byId.get(waiting.bookingId)).toBe('waiting_for_unite');
    expect(byId.get(attention.bookingId)).toBe('needs_attention');
    expect(byId.get(missing.bookingId)).toBe('missing_in_external');
    expect(byId.get(plain)).toBeNull();
    for (const b of page.data) validate('Booking', b);
  });

  it("tenant B cannot read tenant A's booking (same 404 as unknown); its own bookings carry their state", async () => {
    const who = await contactOf(A, locA);
    const ub = await uniteBooking(A, connA, locA, who);
    const foreign = await get(adminB, `/v1/bookings/${ub.bookingId}`);
    const unknown = await get(adminB, `/v1/bookings/${uuidv7()}`);
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    const whoB = await contactOf(B, locB);
    const own = await uniteBooking(B, connB, locB, whoB);
    expect(ok(await get(adminB, `/v1/bookings/${own.bookingId}`), 200).sync_state).toBe('in_sync');
  });
});

describe('the queue table holds no name or PIN', () => {
  it('no row of sync_attention_item contains the synthetic name or PIN', async () => {
    const pg = await t.raw('postgres');
    const r = await pg.query<{ n: string }>(
      `select count(*)::text as n from platform.sync_attention_item x
        where strpos(lower(x::text), lower($1)) > 0 or strpos(lower(x::text), lower($2)) > 0`,
      [PERSON, PIN],
    );
    expect(Number(r.rows[0]?.n)).toBe(0);
  });
});
