// M6-12 notification types over HTTP (PADR-062), tested through the contract in api/openapi.yaml: every route is in the
// contract and every answer validates against its schema; the permissions (view, manage, publish, conversations.manage);
// the cutover as an admin does it (wording, the old-sender confirmation, the impact, the switch with its start time, the
// backfill armed once, the send report, the "got this twice" flag, the switch-off and the rollback list); the ordinary
// workflow routes refuse a system workflow; and tenant B answers byte-identical for tenant A's workflow id, flag target
// and type as for an unknown one, while B's own cutover works.
//
// Contract note for the owner: no new Problem code is introduced (the refusals are `bad_request` with field codes), and
// every notification path is new, so the GitHub oasdiff gate has only additions to look at. The `errors[].code` values
// (out_of_bounds, old_sender_off_at/required, template_is_marketing, system_workflow ...) are field codes, not Problem codes.
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { createWorkflowEngine } from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { registerWorkflowRoutes } from '../src/platform/automation/routes.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  upsertConversation,
} from '../src/platform/inbound/index.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { registerNotificationRoutes } from '../src/platform/notifications/routes.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, stable, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const DAY = 86_400_000;
const clock = new TestClock('2026-12-01T06:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
registry.register(idempotencyExpireKind(clock, () => registry));
const permissions = registerConversationPermissions(platformPermissions());
const automation = new AutomationRegistry();
registerWorkflowTriggers(automation);
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => undefined });

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} in ${JSON.stringify(value)}`);
};

let t: TestDb;
let api: ApiHarness;
interface Side {
  tenantId: string;
  locationId: string;
  serviceId: string;
  connection: string;
  admin: { kind: 'membership'; id: string };
  /** every permission this API needs */
  cookie: string;
}
let A: Side;
let B: Side;
let viewer: string; // workflows.view only (tenant A)
let manager: string; // workflows.view + workflows.manage (tenant A)
let publisher: string; // workflows.view + workflows.publish (tenant A)
let nobody: string; // a session with no workflows permission (tenant A)
const ALL = [
  'workflows.view',
  'workflows.manage',
  'workflows.publish',
  'conversations.manage',
  'locations.view',
];
const T0 = new Date('2026-12-02T06:00:00Z'); // the start time the admin picks (a day ahead)

async function member(tenantId: string, perms: string[]): Promise<string> {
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
  who.set(membershipId, { tenantId, perms });
  lastMember = membershipId;
  return makeSession(t.db, tenantId, membershipId, clock.now(), perms);
}
let lastMember = '';
/** the sessions we made: a clock that jumps days would log every one of them out, so a test that jumps renews them */
const who = new Map<string, { tenantId: string; perms: string[] }>();
async function renew(): Promise<void> {
  const make = (membershipId: string) => {
    const w = who.get(membershipId) as { tenantId: string; perms: string[] };
    return makeSession(t.db, w.tenantId, membershipId, clock.now(), w.perms);
  };
  A.cookie = await make(A.admin.id);
  B.cookie = await make(B.admin.id);
  viewer = await make(viewerId);
  manager = await make(managerId);
  publisher = await make(publisherId);
  nobody = await make(nobodyId);
}
let viewerId = '';
let managerId = '';
let publisherId = '';
let nobodyId = '';

async function side(label: string, country: 'AE' | 'IN'): Promise<Side> {
  const tenant = await makeTenant(t.db, `M612 API ${label}`, country);
  const admin = { kind: 'membership' as const, id: tenant.adminMembershipId as string };
  who.set(admin.id, { tenantId: tenant.tenantId, perms: ALL });
  const cookie = await makeSession(t.db, tenant.tenantId, admin.id, clock.now(), ALL);
  const connection = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-m612api-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_m612api_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_m612api_${label}`.slice(0, 60),
    });
  });
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    for (const [name, meta, platform] of [
      ['visit_reminder', 'UTILITY', 'transactional'],
      ['spring_offer', 'MARKETING', 'marketing'],
    ] as const)
      await registerTemplate(
        tx,
        {
          connection_id: connection,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: platform,
        },
        clock,
      );
    return { locationId: l.id, serviceId: s.id };
  });
  return { tenantId: tenant.tenantId, admin, cookie, connection, ...base };
}

let resourceSeq = 0;
async function book(s: Side, startsAt: Date): Promise<string> {
  const resource = await t.db.withTenant(
    s.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: s.locationId, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  const contact = await t.db.withTenant(
    s.tenantId,
    async (tx) =>
      (
        await createContact(
          {
            tx,
            clock,
            registry,
            actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
            origin: 'user',
          },
          { name: `Api Patient ${resourceSeq}`, locationId: s.locationId },
        )
      ).id,
  );
  return t.db.withTenant(
    s.tenantId,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue: permissions, actor: s.admin, clock }),
            events: { bus, origin: 'user', correlationId: uuidv7() },
          },
          {
            locationId: s.locationId,
            serviceId: s.serviceId,
            startsAt,
            resourceIds: [resource],
            contactIds: [contact],
          },
        )
      ).id,
  );
}

beforeAll(async () => {
  t = await createTestDb();
  // the API's registry holds the engine's work kinds too (the runtime builds the engine for the API and the worker alike):
  // the backfill enqueues the engine's timer
  createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 100_000 }),
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerWorkflowRoutes(server.app, server.pipeline, { clock, registry, automation });
      registerNotificationRoutes(server.app, server.pipeline, { clock, registry });
    },
  });
  A = await side('A', 'AE');
  B = await side('B', 'IN');
  viewer = await member(A.tenantId, ['workflows.view', 'locations.view']);
  viewerId = lastMember;
  manager = await member(A.tenantId, ['workflows.view', 'workflows.manage', 'locations.view']);
  managerId = lastMember;
  publisher = await member(A.tenantId, ['workflows.view', 'workflows.publish', 'locations.view']);
  publisherId = lastMember;
  nobody = await member(A.tenantId, ['locations.view']);
  nobodyId = lastMember;
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const post = (cookie: string, path: string, body?: unknown) => send('POST', cookie, path, body);
const put = (cookie: string, path: string, body: unknown) => send('PUT', cookie, path, body);
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { code: string; errors?: { field: string; code: string }[] };
};
const typeOf = async (cookie: string, code: string) => {
  const res = await get(cookie, `/v1/notification-types/${code}`);
  expect(res.status).toBe(200);
  const body = await res.json();
  validate('NotificationType', body);
  return body;
};

// ====================================================================================================================
describe('M6-12 over HTTP: every route is in the contract and every answer matches it', () => {
  const documented: [string, string][] = [
    ['get', '/v1/notification-types'],
    ['get', '/v1/notification-types/{code}'],
    ['put', '/v1/notification-types/{code}'],
    ['post', '/v1/notification-types/{code}/old-sender-off'],
    ['get', '/v1/notification-types/{code}/impact'],
    ['post', '/v1/notification-types/{code}/switch-on'],
    ['post', '/v1/notification-types/{code}/switch-off'],
    ['get', '/v1/notification-types/{code}/backfill'],
    ['post', '/v1/notification-types/{code}/backfill'],
    ['get', '/v1/notification-types/{code}/send-report'],
    ['get', '/v1/notification-types/{code}/rollback-list'],
    ['post', '/v1/notification-types/{code}/duplicate-flags'],
  ];
  it('each documented method and path is a mounted route, and each mounted notification route is documented', () => {
    for (const [m, p] of documented) {
      expect(spec.paths[p]?.[m], `${m.toUpperCase()} ${p} in the contract`).toBeDefined();
      expect(
        api.server.app.hasRoute({ method: m.toUpperCase() as 'GET', url: p.replace('{code}', ':code') }),
        `${m.toUpperCase()} ${p} is mounted`,
      ).toBe(true);
    }
    const inContract = Object.entries(spec.paths)
      .filter(([p]) => p.startsWith('/v1/notification-types'))
      .flatMap(([p, ops]) =>
        Object.keys(ops)
          .filter((m) => ['get', 'put', 'post'].includes(m))
          .map((m) => `${m} ${p}`),
      );
    expect(inContract.sort()).toEqual(documented.map(([m, p]) => `${m} ${p}`).sort());
  });

  it("lists the five types, off, in the platform's order, each valid against the NotificationType schema", async () => {
    const res = await get(A.cookie, '/v1/notification-types');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.data.map((x: { code: string }) => x.code)).toEqual([
      'booking_confirmation',
      'reminder',
      'same_day_reminder',
      'reschedule_notice',
      'cancellation_notice',
    ]);
    for (const x of body.data) {
      validate('NotificationType', x);
      expect(x).toMatchObject({
        enabled: false,
        start_at: null,
        old_sender_off_at: null,
        workflow_id: null,
        duplicate_flags: 0,
      });
    }
    const reminder = body.data.find((x: { code: string }) => x.code === 'reminder');
    expect(reminder).toMatchObject({
      trigger_event: 'booking.created',
      anchored: true,
      offset_minutes: -1440,
      offset_bounds: { min: -10080, max: -60 },
    });
    expect(body.data.find((x: { code: string }) => x.code === 'cancellation_notice')).toMatchObject({
      trigger_event: 'booking.cancelled',
      anchored: false,
    });
  });

  it('an unknown code answers 404 on every route (a tenant cannot add a sixth type)', async () => {
    const code = 'birthday_greeting';
    const responses = [
      await get(A.cookie, `/v1/notification-types/${code}`),
      await put(A.cookie, `/v1/notification-types/${code}`, { template_name: 'visit_reminder' }),
      await post(A.cookie, `/v1/notification-types/${code}/old-sender-off`),
      await get(A.cookie, `/v1/notification-types/${code}/impact`),
      await post(A.cookie, `/v1/notification-types/${code}/switch-on`, { start_at: T0.toISOString() }),
      await post(A.cookie, `/v1/notification-types/${code}/switch-off`),
      await get(A.cookie, `/v1/notification-types/${code}/backfill`),
      await post(A.cookie, `/v1/notification-types/${code}/backfill`),
      await get(A.cookie, `/v1/notification-types/${code}/send-report`),
      await get(A.cookie, `/v1/notification-types/${code}/rollback-list`),
      await post(A.cookie, `/v1/notification-types/${code}/duplicate-flags`, { conversation_id: uuidv7() }),
    ];
    for (const r of responses) await problem(r, 'not_found');
  });
});

// ====================================================================================================================
describe('M6-12 over HTTP: the permissions', () => {
  it('nobody without a session gets 401; nobody without workflows.view gets 403 on a read', async () => {
    const anon = await fetch(url('/v1/notification-types'), { redirect: 'manual' });
    expect(anon.status).toBe(401);
    await problem(await get(nobody, '/v1/notification-types'), 'forbidden');
    await problem(await get(nobody, '/v1/notification-types/reminder'), 'forbidden');
    await problem(await get(nobody, '/v1/notification-types/reminder/impact'), 'forbidden');
    await problem(await get(nobody, '/v1/notification-types/reminder/backfill'), 'forbidden');
    await problem(await get(nobody, '/v1/notification-types/reminder/send-report'), 'forbidden');
    await problem(await get(nobody, '/v1/notification-types/reminder/rollback-list'), 'forbidden');
    expect((await get(viewer, '/v1/notification-types')).status).toBe(200); // the control: view is enough to read
  });

  it('wording needs workflows.manage; the confirmation, the switch and the backfill need workflows.publish', async () => {
    const body = { template_name: 'visit_reminder', template_language: 'en' };
    await problem(await put(viewer, '/v1/notification-types/same_day_reminder', body), 'forbidden');
    await problem(await put(publisher, '/v1/notification-types/same_day_reminder', body), 'forbidden');
    expect((await put(manager, '/v1/notification-types/same_day_reminder', body)).status).toBe(200);
    await problem(
      await post(manager, '/v1/notification-types/same_day_reminder/old-sender-off'),
      'forbidden',
    );
    await problem(await post(viewer, '/v1/notification-types/same_day_reminder/old-sender-off'), 'forbidden');
    await problem(
      await post(manager, '/v1/notification-types/same_day_reminder/switch-on', {
        start_at: T0.toISOString(),
      }),
      'forbidden',
    );
    await problem(await post(manager, '/v1/notification-types/same_day_reminder/switch-off'), 'forbidden');
    await problem(await post(manager, '/v1/notification-types/same_day_reminder/backfill'), 'forbidden');
    expect((await post(publisher, '/v1/notification-types/same_day_reminder/old-sender-off')).status).toBe(
      200,
    );
    // none of the refused attempts changed anything
    const after = await typeOf(A.cookie, 'same_day_reminder');
    expect(after.enabled).toBe(false);
  });

  it('flagging "the patient got this twice" needs conversations.manage', async () => {
    const conv = await t.db.withTenant(A.tenantId, (tx) =>
      upsertConversation(tx, A.connection, '971500009301', clock),
    );
    await problem(
      await post(viewer, '/v1/notification-types/reminder/duplicate-flags', { conversation_id: conv.id }),
      'forbidden',
    );
    expect(
      (await post(A.cookie, '/v1/notification-types/reminder/duplicate-flags', { conversation_id: conv.id }))
        .status,
    ).toBe(204);
  });
});

// ====================================================================================================================
describe('M6-12 over HTTP: the cutover as an admin does it', () => {
  it("wording and timing: set within bounds; out of bounds and a trigger in the body are refused; the trigger is never a tenant's", async () => {
    const ok = await put(A.cookie, '/v1/notification-types/reminder', {
      template_name: 'visit_reminder',
      template_language: 'en',
      offset_minutes: -2880,
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    validate('NotificationType', body);
    expect(body).toMatchObject({
      template_name: 'visit_reminder',
      template_language: 'en',
      offset_minutes: -2880,
      enabled: false,
    });
    // inside the schema but outside the reminder's own bounds (a week to an hour before): the type's own refusal
    for (const bad of [-10_081, -59, -30, 100]) {
      const res = await put(A.cookie, '/v1/notification-types/reminder', { offset_minutes: bad });
      const p = await problem(res, 'bad_request');
      expect(p.errors, String(bad)).toEqual([{ field: 'offset_minutes', code: 'out_of_bounds' }]);
    }
    // outside even the contract's range: refused by the schema
    for (const bad of [-20_161, 20_161, 1.5])
      await problem(
        await put(A.cookie, '/v1/notification-types/reminder', { offset_minutes: bad }),
        'bad_request',
      );
    // the trigger, the switch, the code: a tenant can put them in a body, and they are dropped - the answer shows the
    // platform's trigger, the type still off, the same code
    for (const extra of [
      { trigger_event: 'booking.cancelled' },
      { enabled: true },
      { code: 'sixth' },
      { system_type: 'x' },
      { start_at: T0.toISOString() },
    ]) {
      const res = await put(A.cookie, '/v1/notification-types/reminder', {
        template_name: 'visit_reminder',
        ...extra,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        code: 'reminder',
        trigger_event: 'booking.created',
        enabled: false,
        start_at: null,
      });
    }
    await problem(
      await put(A.cookie, '/v1/notification-types/reminder', { location_ids: ['not-a-uuid'] }),
      'bad_request',
    );
    const unknownLocation = await put(A.cookie, '/v1/notification-types/reminder', {
      location_ids: [uuidv7()],
    });
    expect((await problem(unknownLocation, 'bad_request')).errors).toEqual([
      { field: 'location_ids', code: 'unknown_location' },
    ]);
    const again = await typeOf(A.cookie, 'reminder');
    expect(again).toMatchObject({
      trigger_event: 'booking.created',
      offset_minutes: -2880,
      location_ids: [],
    });
  });

  it('switch-on is refused without the old-sender confirmation, then with a marketing template; accepted with both right', async () => {
    const on = (start = T0) =>
      post(A.cookie, '/v1/notification-types/booking_confirmation/switch-on', {
        start_at: start.toISOString(),
      });
    await put(A.cookie, '/v1/notification-types/booking_confirmation', {
      template_name: 'visit_reminder',
      template_language: 'en',
    });
    expect((await problem(await on(), 'bad_request')).errors).toEqual([
      { field: 'old_sender_off_at', code: 'required' },
    ]);
    expect((await typeOf(A.cookie, 'booking_confirmation')).enabled).toBe(false);
    clock.set(new Date('2026-12-01T07:00:00Z'));
    const confirmed = await post(A.cookie, '/v1/notification-types/booking_confirmation/old-sender-off');
    expect(confirmed.status).toBe(200);
    const c = await confirmed.json();
    validate('NotificationType', c);
    expect(c).toMatchObject({
      enabled: false,
      old_sender_off_at: '2026-12-01T07:00:00.000Z',
      old_sender_off_by: A.admin.id,
    });
    // a template Meta classes as marketing blocks it
    await put(A.cookie, '/v1/notification-types/booking_confirmation', { template_name: 'spring_offer' });
    expect((await problem(await on(), 'bad_request')).errors).toEqual([
      { field: 'template_name', code: 'template_is_marketing' },
    ]);
    await put(A.cookie, '/v1/notification-types/booking_confirmation', { template_name: 'no_such_template' });
    expect((await problem(await on(), 'bad_request')).errors).toEqual([
      { field: 'template_name', code: 'unknown_template' },
    ]);
    expect((await typeOf(A.cookie, 'booking_confirmation')).enabled).toBe(false);
    // right template, confirmed, a start time: on
    await put(A.cookie, '/v1/notification-types/booking_confirmation', { template_name: 'visit_reminder' });
    const res = await on();
    expect(res.status).toBe(200);
    const body = await res.json();
    validate('NotificationType', body);
    expect(body).toMatchObject({ enabled: true, start_at: T0.toISOString() });
    expect(body.workflow_id).toMatch(/^[0-9a-f-]{36}$/);
    // a start_at that is not a date, or missing, is 400
    await problem(
      await post(A.cookie, '/v1/notification-types/booking_confirmation/switch-on', { start_at: 'tomorrow' }),
      'bad_request',
    );
    await problem(
      await post(A.cookie, '/v1/notification-types/booking_confirmation/switch-on', {}),
      'bad_request',
    );
  });

  it('impact, backfill preview, backfill armed once (and a replay answers the same), send report, switch-off, rollback list', async () => {
    const bookingA = await book(A, new Date(T0.getTime() + 2 * DAY));
    const bookingB = await book(A, new Date(T0.getTime() + 3 * DAY));
    await put(A.cookie, '/v1/notification-types/reminder', {
      template_name: 'visit_reminder',
      template_language: 'en',
      offset_minutes: -1440,
    });
    await post(A.cookie, '/v1/notification-types/reminder/old-sender-off');
    // impact before the switch, asked about a start time the admin is considering
    const impactRes = await get(
      A.cookie,
      `/v1/notification-types/reminder/impact?start_at=${encodeURIComponent(T0.toISOString())}`,
    );
    expect(impactRes.status).toBe(200);
    const impact = await impactRes.json();
    validate('NotificationImpact', impact);
    expect(impact).toMatchObject({ code: 'reminder', due_bookings: 2, due_recipients: 2, start_at: null });
    await problem(await get(A.cookie, '/v1/notification-types/reminder/impact?start_at=soon'), 'bad_request');
    // switch on, preview, arm
    expect(
      (await post(A.cookie, '/v1/notification-types/reminder/switch-on', { start_at: T0.toISOString() }))
        .status,
    ).toBe(200);
    const previewRes = await get(A.cookie, '/v1/notification-types/reminder/backfill');
    const preview = await previewRes.json();
    validate('NotificationBackfill', preview);
    expect(preview).toMatchObject({ code: 'reminder', bookings: 2, recipients: 2, armed_at: null });
    const key = uuidv7();
    const armedRes = await send('POST', A.cookie, '/v1/notification-types/reminder/backfill', undefined, {
      'idempotency-key': key,
    });
    expect(armedRes.status).toBe(200);
    const armed = await armedRes.json();
    validate('NotificationBackfill', armed);
    expect(armed).toMatchObject({ armed: preview.bookings, bookings: 2 });
    expect(armed.armed_at).not.toBeNull();
    // the same request again (a retry): the same answer, flagged as a replay, and nothing more armed
    const replay = await send('POST', A.cookie, '/v1/notification-types/reminder/backfill', undefined, {
      'idempotency-key': key,
    });
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual(armed);
    // a new request (a new key): arms nothing and answers the time the first one ran
    const second = await (await post(A.cookie, '/v1/notification-types/reminder/backfill')).json();
    expect(second).toMatchObject({ armed: 0, armed_at: armed.armed_at });
    const runs = await t.db.withTenant(A.tenantId, async (tx) =>
      (
        await sql<{ entity_id: string }>`
        select r.entity_id from platform.workflow_run r join platform.workflow w on w.id = r.workflow_id
         where w.system_type = 'reminder' order by 1`.execute(tx.db)
      ).rows.map((r) => r.entity_id),
    );
    expect(runs.sort()).toEqual([bookingA, bookingB].sort());
    // the type now reports its backfill
    expect(await typeOf(A.cookie, 'reminder')).toMatchObject({ enabled: true, backfill_armed_runs: 2 });
    // the send report: a valid list (nothing sent yet)
    const report = await (await get(A.cookie, '/v1/notification-types/reminder/send-report')).json();
    expect(report).toEqual({ data: [] });
    // switch off; a second switch-off, on a type that is off, answers 404
    clock.set(new Date('2026-12-02T08:00:00Z'));
    await renew();
    const off = await post(A.cookie, '/v1/notification-types/reminder/switch-off');
    expect(off.status).toBe(200);
    const offBody = await off.json();
    validate('NotificationType', offBody);
    expect(offBody).toMatchObject({ enabled: false, switched_off_at: '2026-12-02T08:00:00.000Z' });
    await problem(await post(A.cookie, '/v1/notification-types/reminder/switch-off'), 'not_found');
    // the rollback list: the reminders due while it was off (24 h before day 2 and day 3 of T0), at a later time
    clock.set(new Date(T0.getTime() + 1 * DAY + 1000)); // the first reminder fell due (24 h before day 2), the second has not
    await renew();
    const list = await (await get(A.cookie, '/v1/notification-types/reminder/rollback-list')).json();
    expect(list.data.map((r: { booking_id: string }) => r.booking_id)).toEqual([bookingA]);
    expect(Object.keys(list.data[0]).sort()).toEqual(['booking_id', 'due_at', 'location_id', 'starts_at']);
    expect(new Date(list.data[0].due_at).toISOString()).toBe(new Date(T0.getTime() + 1 * DAY).toISOString());
    clock.set(new Date(T0.getTime() + 2 * DAY + 1000)); // now the second has too
    await renew();
    const later = await (await get(A.cookie, '/v1/notification-types/reminder/rollback-list')).json();
    expect(later.data.map((r: { booking_id: string }) => r.booking_id).sort()).toEqual(
      [bookingA, bookingB].sort(),
    );
  });

  it('a "got this twice" flag: 204, the count appears on the types, a second flag on the same thread is the same report, an unknown thread is 404', async () => {
    const conv = await t.db.withTenant(A.tenantId, (tx) =>
      upsertConversation(tx, A.connection, '971500009302', clock),
    );
    const before = (await typeOf(A.cookie, 'same_day_reminder')).duplicate_flags;
    const first = await post(A.cookie, '/v1/notification-types/same_day_reminder/duplicate-flags', {
      conversation_id: conv.id,
    });
    expect(first.status).toBe(204);
    await post(A.cookie, '/v1/notification-types/same_day_reminder/duplicate-flags', {
      conversation_id: conv.id,
    });
    expect((await typeOf(A.cookie, 'same_day_reminder')).duplicate_flags).toBe(before + 1);
    await problem(
      await post(A.cookie, '/v1/notification-types/same_day_reminder/duplicate-flags', {
        conversation_id: uuidv7(),
      }),
      'not_found',
    );
    await problem(
      await post(A.cookie, '/v1/notification-types/same_day_reminder/duplicate-flags', {}),
      'bad_request',
    );
  });
});

// ====================================================================================================================
describe('M6-12 over HTTP: the ordinary workflow routes refuse a system workflow', () => {
  it('the system workflow is listed and marked; edit, publish, pause, resume and archive answer 400 system_workflow and change nothing', async () => {
    const reminder = await typeOf(A.cookie, 'booking_confirmation');
    const id = reminder.workflow_id as string;
    expect(id).toBeTruthy();
    const list = await (await get(A.cookie, '/v1/workflows')).json();
    const row = list.data.find((w: { id: string }) => w.id === id);
    expect(row).toMatchObject({
      system_type: 'booking_confirmation',
      status: 'active',
      name: 'notification:booking_confirmation',
    });
    const before = await (await get(A.cookie, `/v1/workflows/${id}`)).json();
    const definition = {
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          params: { template: 'visit_reminder', language: 'en', category: 'transactional' },
        },
      ],
    };
    const attempts = [
      await put(A.cookie, `/v1/workflows/${id}/draft`, { trigger_event: 'booking.cancelled', definition }),
      await post(A.cookie, `/v1/workflows/${id}/publish`, {}),
      await post(A.cookie, `/v1/workflows/${id}/pause`),
      await post(A.cookie, `/v1/workflows/${id}/resume`),
      await post(A.cookie, `/v1/workflows/${id}/archive`),
    ];
    for (const r of attempts)
      expect((await problem(r, 'bad_request')).errors).toEqual([
        { field: 'status', code: 'system_workflow' },
      ]);
    expect(await (await get(A.cookie, `/v1/workflows/${id}`)).json()).toEqual(before);
    // the control: an ordinary workflow of the same tenant takes the same writes
    const created = await post(A.cookie, '/v1/workflows', {
      name: 'my own follow-up',
      trigger_event: 'booking.created',
      definition,
    });
    expect(created.status).toBe(201);
    const own = (await created.json()).id as string;
    expect(
      (await put(A.cookie, `/v1/workflows/${own}/draft`, { trigger_event: 'booking.created', definition }))
        .status,
    ).toBe(204);
    expect((await post(A.cookie, `/v1/workflows/${own}/publish`, {})).status).toBe(200);
    expect((await post(A.cookie, `/v1/workflows/${own}/pause`)).status).toBe(204);
  });
});

// ====================================================================================================================
describe('M6-12 over HTTP: isolation - a type, a switch, an impact, a backfill or a flag of tenant A is nothing to tenant B', () => {
  it("B sees five types off and empty while A has some on; B's lists, impact and report hold none of A", async () => {
    const a = await get(A.cookie, '/v1/notification-types');
    const aTypes = (await a.json()).data as { enabled: boolean; code: string }[];
    expect(aTypes.some((x) => x.enabled)).toBe(true); // A has something on (the cutover tests above)
    const b = await (await get(B.cookie, '/v1/notification-types')).json();
    expect(b.data).toHaveLength(5);
    for (const x of b.data) {
      validate('NotificationType', x);
      expect(x).toMatchObject({
        enabled: false,
        template_name: null,
        workflow_id: null,
        old_sender_off_at: null,
        duplicate_flags: 0,
        backfill_armed_at: null,
      });
    }
    const workflowsB = await (await get(B.cookie, '/v1/workflows')).json();
    expect(workflowsB.data).toEqual([]);
    expect(await (await get(B.cookie, '/v1/notification-types/reminder/send-report')).json()).toEqual({
      data: [],
    });
    expect(await (await get(B.cookie, '/v1/notification-types/reminder/rollback-list')).json()).toEqual({
      data: [],
    });
    // B asks the impact with the same start time: it counts B's own (none yet), not A's two bookings
    expect(
      await (
        await get(
          B.cookie,
          `/v1/notification-types/reminder/impact?start_at=${encodeURIComponent(T0.toISOString())}`,
        )
      ).json(),
    ).toMatchObject({ due_bookings: 0 });
    // the backfill of a type B never switched on is a plain 404 for B, though A armed one
    await problem(await post(B.cookie, '/v1/notification-types/reminder/backfill'), 'not_found');
    await problem(await post(B.cookie, '/v1/notification-types/reminder/switch-off'), 'not_found');
  });

  it('A\'s workflow id and A\'s conversation answer for B exactly as an unknown id does - no 400 "system_workflow", no hint it exists', async () => {
    const aWorkflow = (await typeOf(A.cookie, 'booking_confirmation')).workflow_id as string;
    const aConversation = (
      await t.db.withTenant(A.tenantId, (tx) => upsertConversation(tx, A.connection, '971500009303', clock))
    ).id;
    const unknown = uuidv7();
    const definition = {
      steps: [
        {
          id: 'send',
          type: 'action',
          action: 'send_message',
          params: { template: 'visit_reminder', language: 'en', category: 'transactional' },
        },
      ],
    };
    const same = async (a: () => Promise<Response>, b: () => Promise<Response>) => {
      const [x, y] = [await whole(await a()), await whole(await b())];
      expect(x).toEqual(y);
      expect(x.status).toBe(404);
    };
    await same(
      () => get(B.cookie, `/v1/workflows/${aWorkflow}`),
      () => get(B.cookie, `/v1/workflows/${unknown}`),
    );
    await same(
      () =>
        put(B.cookie, `/v1/workflows/${aWorkflow}/draft`, { trigger_event: 'booking.created', definition }),
      () => put(B.cookie, `/v1/workflows/${unknown}/draft`, { trigger_event: 'booking.created', definition }),
    );
    await same(
      () => post(B.cookie, `/v1/workflows/${aWorkflow}/publish`, {}),
      () => post(B.cookie, `/v1/workflows/${unknown}/publish`, {}),
    );
    await same(
      () => post(B.cookie, `/v1/workflows/${aWorkflow}/pause`),
      () => post(B.cookie, `/v1/workflows/${unknown}/pause`),
    );
    await same(
      () => post(B.cookie, `/v1/workflows/${aWorkflow}/resume`),
      () => post(B.cookie, `/v1/workflows/${unknown}/resume`),
    );
    await same(
      () => post(B.cookie, `/v1/workflows/${aWorkflow}/archive`),
      () => post(B.cookie, `/v1/workflows/${unknown}/archive`),
    );
    await same(
      () =>
        post(B.cookie, '/v1/notification-types/reminder/duplicate-flags', { conversation_id: aConversation }),
      () => post(B.cookie, '/v1/notification-types/reminder/duplicate-flags', { conversation_id: unknown }),
    );
    // and nothing of A's changed
    expect((await typeOf(A.cookie, 'booking_confirmation')).enabled).toBe(true);
    expect((await typeOf(B.cookie, 'reminder')).duplicate_flags).toBe(0);
  });

  it("B can run its own cutover (the control): B's switch-on, backfill and flag work and are B's alone", async () => {
    // the clock has moved on in the tests above: B's start time and visit are relative to now
    const startB = new Date(clock.now().getTime() + 60_000);
    const bookingB = await book(B, new Date(clock.now().getTime() + 3 * DAY));
    expect(
      (
        await put(B.cookie, '/v1/notification-types/reminder', {
          template_name: 'visit_reminder',
          template_language: 'en',
        })
      ).status,
    ).toBe(200);
    expect((await post(B.cookie, '/v1/notification-types/reminder/old-sender-off')).status).toBe(200);
    expect(
      (await post(B.cookie, '/v1/notification-types/reminder/switch-on', { start_at: startB.toISOString() }))
        .status,
    ).toBe(200);
    const preview = await (await get(B.cookie, '/v1/notification-types/reminder/backfill')).json();
    expect(preview).toMatchObject({ bookings: 1, recipients: 1 });
    const armed = await (await post(B.cookie, '/v1/notification-types/reminder/backfill')).json();
    expect(armed.armed).toBe(1);
    const runsB = await t.db.withTenant(B.tenantId, async (tx) =>
      (await sql<{ entity_id: string }>`select entity_id from platform.workflow_run`.execute(tx.db)).rows.map(
        (r) => r.entity_id,
      ),
    );
    expect(runsB).toEqual([bookingB]);
    const conv = await t.db.withTenant(B.tenantId, (tx) =>
      upsertConversation(tx, B.connection, '971500009304', clock),
    );
    expect(
      (await post(B.cookie, '/v1/notification-types/reminder/duplicate-flags', { conversation_id: conv.id }))
        .status,
    ).toBe(204);
    expect((await typeOf(B.cookie, 'reminder')).duplicate_flags).toBe(1);
    // A's reminder is unchanged by any of it (A switched it off in the cutover test above, with its own two runs)
    const reminderA = await typeOf(A.cookie, 'reminder');
    expect(reminderA.backfill_armed_runs).toBe(2);
    expect(reminderA.duplicate_flags).toBe(1); // A's own flag from the permissions test, not B's
  });
});
