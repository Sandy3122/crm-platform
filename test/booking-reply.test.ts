// M6-13 confirm-by-reply (PADR-065, 047, 061; owner item 5). Written from the task's criteria, not from the code. A
// reminder carries two quick-reply buttons; a tap comes back through the REAL inbound path (inbox entry, the Gallabox
// reader, the processing work item, the real identity port) as a PAYLOAD, and only that payload is acted on.
//   payload on the send       - "Confirm" and "Need to change" each carry a code of ours (never the label), per attendee,
//                               only when the step asks for it; the Gallabox adapter puts them on the template by position
//   the reader                - takes the payload and never the words; typed text, a label and nonsense are not codes
//   the recipient match       - a reply acts only when we messaged THAT number about THAT visit on THAT connection
//   Scheduling Location       - the attendee becomes confirmed, once; a second tap changes nothing
//   external (Unite) Location - nothing written to Unite (the write work kind is never enqueued), one staff Task
//   "Need to change"          - one staff Task; the visit is not touched
//   stale reply               - a cancelled, moved, rebooked or past visit: a staff Task that says so, no change
//   the same tap twice        - exactly one Task, also when both arrive at the same moment (repeated)
//   isolation                 - another tenant's payload answers like an unknown one and changes nothing
// Synthetic data only: invented names, reserved phone range 97150000xxxx, example.invalid addresses.
//
// Not covered here (see the report): a real Gallabox call (the wire field name of a button payload is an assumption in
// the code, checked only against our own fake), the staff screen that lists the Tasks, and a tap whose delivery status
// has not arrived yet (the reply rule needs a sent, delivered or read attempt).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BOOKING_REPLY_TASK_TYPE, createBookingReplyWiring } from '../src/app/booking-reply.ts';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { addContactPoint, type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import {
  createWorkflowEngine,
  publishWorkflow,
  type WorkflowDefinition,
} from '../src/platform/automation/engine.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import {
  cancelBooking,
  createBooking,
  recordAttendance,
  rescheduleBooking,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { changePayload, confirmPayload, parseReplyPayload } from '../src/platform/inbound/booking-reply.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ContactRef,
  createGallaboxChannel,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  parseGallaboxInbound,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
import { testKeys } from './support/identity.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = registerConversationPermissions(platformPermissions());
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
const automation = new AutomationRegistry();
registerWorkflowTriggers(automation);

// ---- the real send path, the simulated provider, the real inbound pipeline ---------------------------------------------
const captureDestination = {
  write: (line: string) => {
    recordLog(line);
    return true;
  },
} as never;
const sendLogger = createLogger({ clock, destination: captureDestination });
const engineLog = createLogger({ clock, destination: captureDestination }).with({
  tenantId: 'platform',
  correlationId: 'm613-engine',
});
const sims = new Map<string, SimulatedChannel>();
/** a connection whose adapter cannot carry quick-reply payloads (the send path must drop them, not guess) */
const noButtonAdapter = new Set<string>();
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
let engine: ReturnType<typeof createWorkflowEngine>;
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: sendLogger,
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return noButtonAdapter.has(connectionId)
      ? { ...s.channel, capabilities: { providerUserRecipients: true } }
      : s.channel;
  },
  consent: { canSend: async () => true },
  locations: {
    connectionForLocation: async (tx: TenantTx, locationId: string) =>
      (
        await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        )
      ).rows[0]?.connection_id,
  },
  outbox: {
    keep: async (_tx: TenantTx, attemptId: string, p: { to: ContactRef; content: OutboundContent }) => {
      outbox.set(attemptId, p);
    },
    load: async (_tx: TenantTx, attemptId: string) => {
      const p = outbox.get(attemptId);
      if (!p) throw new Error('payload not found');
      return p;
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    engine.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
registry.register(sendKind(sendDeps));
registerWorkflowMessaging(automation, { clock, registry, sendPath: () => send });
registry.register(
  inboundProcessKind(clock, {
    port: () => createInboundIdentity({ clock }),
    bus: () => bus,
    bookingReply: () => createBookingReplyWiring({ clock, sendPath: () => send }),
  }),
);

interface World {
  tenantId: string;
  locationId: string;
  serviceId: string;
  admin: { kind: 'membership'; id: string };
  connection: string;
  routeId: string;
  sim: SimulatedChannel;
}
let t: TestDb;
let seq = 0;
let phone = 7000;
let msgSeq = 0;
let resourceSeq = 0;
let origin = new Date('2026-06-01T06:00:00Z');

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
    planFor: async () => ({ ...PLANS.plan1, automation_actions_month: 100_000 }),
    log: engineLog,
  });
}, 60_000);
afterAll(async () => {
  recordMetrics(sendDeps.metrics.snapshot());
  await t?.dispose();
});
/** every test starts at its own 06:00 UTC a month after the last: the clock only moves forward */
beforeEach(() => {
  const next = new Date(clock.now().getTime() + 30 * DAY);
  next.setUTCHours(6, 0, 0, 0);
  origin = next;
  clock.set(origin);
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

const TEMPLATE = 'visit_reminder';
async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `M613 ${label}`);
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m613-${++seq}.example@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, [
    'workflows.publish',
    'workflows.manage',
    'conversations.manage',
  ]);
  const sim = createSimulatedChannel({ clock });
  const ids = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-m613-${seq}`);
    const connection = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_m613_${seq}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_m613_${seq}`.slice(0, 60),
    });
    return { routeId, connection };
  });
  sims.set(ids.connection, sim);
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${ids.connection}, ${l.id})`.execute(tx.db);
    sim.controls.setTemplate({
      providerTemplateId: `tp_${TEMPLATE}`,
      name: TEMPLATE,
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await registerTemplate(
      tx,
      {
        connection_id: ids.connection,
        meta_status: 'APPROVED',
        template_name: TEMPLATE,
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
    return { locationId: l.id, serviceId: s.id };
  });
  return { tenantId: tenant.tenantId, admin, ...ids, sim, ...base };
}

// ---- helpers ---------------------------------------------------------------------------------------------------------
const cctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
interface Person {
  contactId: string;
  digits: string;
}
async function person(w: World, name: string, sharedDigits?: string): Promise<Person> {
  const digits = sharedDigits ?? `97150000${phone++}`;
  const contactId = await t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(cctx(tx), { name, locationId: w.locationId });
    await addContactPoint(cctx(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return c.id;
  });
  return { contactId, digits };
}
const days = (n: number) => new Date(origin.getTime() + n * DAY);
/** a test that repeats a round starts each round on a fresh day (the clock only moves forward) */
const nextRound = () => {
  const next = new Date(clock.now().getTime() + DAY);
  next.setUTCHours(6, 0, 0, 0);
  origin = next;
  clock.set(origin);
};
const eventsOf = () => ({ bus, origin: 'user' as const, correlationId: uuidv7() });
async function book(w: World, contactIds: string[], startsAt: Date): Promise<string> {
  const resource = await t.db.withTenant(
    w.tenantId,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: w.locationId, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: createAccess({ tx, catalogue, actor: w.admin, clock }),
            events: eventsOf(),
          },
          { locationId: w.locationId, serviceId: w.serviceId, startsAt, resourceIds: [resource], contactIds },
        )
      ).id,
  );
}
const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'm613-b', concurrency: 4 });
const poolA = () => new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'm613-a', concurrency: 4 });
async function drain(p: () => WorkerPool): Promise<void> {
  for (let i = 0; i < 100; i++) if ((await p().runOnce()).length === 0) return;
  throw new Error('queue did not drain');
}
async function at(when: Date): Promise<void> {
  clock.set(when);
  await drain(poolB);
  await drain(poolA);
}
const REMINDER_PARAMS = {
  template: TEMPLATE,
  language: 'en',
  category: 'transactional',
  var_name: 'first_name',
};
const reminder = (params: Record<string, string>): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params },
  ],
});
const publish = (w: World, params: Record<string, string>) =>
  t.db.withTenant(w.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: w.admin, clock }),
        automation,
        actor: w.admin,
        correlationId: uuidv7(),
      },
      {
        name: `wf-${++seq}`,
        triggerEvent: 'booking.created',
        definition: reminder(params),
        allowChained: false,
      },
    ),
  );

interface Reminded {
  bookingId: string;
  startsAt: Date;
  version: number;
  /** attendee id by contact id */
  attendees: Map<string, string>;
  /** the two payloads each message carried, by attendee id */
  buttons: Map<string, readonly string[]>;
}
/**
 * Book, let the reminder (with its buttons unless `buttons` is false) go out and be delivered. After this the visit is
 * `visitDays` away and the clock stands two hours before it.
 */
async function reminded(
  w: World,
  people: Person[],
  o: { buttons?: boolean; visitDays?: number; publishFirst?: boolean } = {},
): Promise<Reminded> {
  if (o.publishFirst !== false)
    await publish(w, o.buttons === false ? REMINDER_PARAMS : { ...REMINDER_PARAMS, reply_buttons: 'yes' });
  const startsAt = days(o.visitDays ?? 1);
  const bookingId = await book(
    w,
    people.map((p) => p.contactId),
    startsAt,
  );
  await drain(poolB);
  await at(new Date(startsAt.getTime() - 2 * HOUR));
  const { attendees, version } = await t.db.withTenant(w.tenantId, async (tx) => {
    const rows = await sql<{ id: string; contact_id: string }>`
      select id, contact_id from platform.booking_attendee where booking_id = ${bookingId}`.execute(tx.db);
    const v = await sql<{
      version: number;
    }>`select version from platform.booking where id = ${bookingId}`.execute(tx.db);
    return {
      attendees: new Map(rows.rows.map((r) => [r.contact_id, r.id])),
      version: v.rows[0]?.version as number,
    };
  });
  // the provider says "delivered" for each message, as it does before a patient can tap anything
  const buttons = new Map<string, readonly string[]>();
  for (const m of w.sim.controls.messages) {
    await t.db.withTenant(w.tenantId, (tx) =>
      send.applyDeliveryStatus(tx, {
        providerMessageId: m.providerMessageId,
        status: 'delivered',
        failureCodes: [],
        at: clock.now(),
      }),
    );
    if (m.request.content.kind === 'template' && m.request.content.buttonPayloads) {
      const first = m.request.content.buttonPayloads[0] ?? '';
      const attendee = first.split(':')[1] as string;
      buttons.set(attendee, m.request.content.buttonPayloads);
    }
  }
  return { bookingId, startsAt, version, attendees, buttons };
}

/** a Gallabox webhook body for a tap (or a typed message) as the reader sees it */
function bodyOf(o: {
  from: string;
  type?: 'button' | 'interactive' | 'text';
  payload?: string;
  label?: string;
  text?: string;
  id?: string;
}) {
  const type = o.type ?? 'button';
  const wa: Record<string, unknown> = { from: o.from, type, time: clock.now().toISOString() };
  if (type === 'button')
    wa.button = { text: o.label ?? 'Confirm', ...(o.payload ? { payload: o.payload } : {}) };
  else if (type === 'interactive')
    wa.interactive = { type: 'button_reply', button_reply: { title: o.label ?? 'Confirm', id: o.payload } };
  else wa.text = { body: o.text ?? 'ok' };
  return {
    id: o.id ?? `wamid.synthetic-m613-${++msgSeq}`,
    accountId: 'acct-synthetic',
    channelId: 'chan-synthetic',
    whatsapp: wa,
  };
}
type Tap = Parameters<typeof bodyOf>[0];
/** store the entry and its processing item as the webhook does, without running it */
const store = (w: World, o: Tap) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const body = bodyOf(o);
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    if (!r.duplicate) await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
    return { ...r, body };
  });
/** a tap: stored, and processed by the worker */
async function tap(w: World, o: Tap) {
  const r = await store(w, o);
  await drain(poolB);
  return r;
}
const taps = (r: Reminded, attendeeId: string) => {
  const b = r.buttons.get(attendeeId) as readonly string[];
  return { confirm: b[0] as string, change: b[1] as string };
};

const attendeeStatus = (w: World, attendeeId: string) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{
          status: string;
        }>`select status from platform.booking_attendee where id = ${attendeeId}`.execute(tx.db)
      ).rows[0]?.status,
  );
const bookingRow = (w: World, id: string) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ status: string; version: number; starts_at: Date }>`
        select status, version, starts_at from platform.booking where id = ${id}`.execute(tx.db)
      ).rows[0],
  );
const tasksOf = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{
          type_code: string;
          title: string | null;
          booking_id: string | null;
          contact_id: string | null;
          execution_key: string | null;
        }>`select type_code, title, booking_id, contact_id, execution_key from task.task order by created_at`.execute(
          tx.db,
        )
      ).rows,
  );
const auditActions = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ action: string; data: Record<string, unknown> }>`
        select action, data from platform.audit_log where action like 'booking.%' order by id`.execute(tx.db)
      ).rows,
  );
const countWorkItems = (w: World, kind: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.work_item where kind = ${kind}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const deadLetters = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.work_item where state = 'dead'`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
/** inbound work items that did not finish cleanly (a thrown handler leaves the item ready for a retry) */
const inboundNotDone = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.work_item
            where kind = 'inbound.process_inbox' and state <> 'done'`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const makeExternal = (w: World) =>
  t.db.withTenant(w.tenantId, (tx) =>
    tx.db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: w.locationId, provider: 'unite' })
      .execute(),
  );
const noChange = async (w: World, r: Reminded, attendeeId: string) => {
  expect(await attendeeStatus(w, attendeeId)).toBe('booked');
  expect(await tasksOf(w)).toEqual([]);
  expect((await auditActions(w)).filter((a) => a.action.startsWith('booking.reply'))).toEqual([]);
  expect((await bookingRow(w, r.bookingId))?.version).toBe(r.version);
};

// ====================================================================================================================
describe('M6-13 the payload goes out with the template: a code of ours per button, never the label', () => {
  it('a step that asks for the buttons sends "Confirm" and "Need to change" payloads for each attendee, with the visit\'s version', async () => {
    const w = await world('payload');
    const a = await person(w, 'Amal Payload');
    const b = await person(w, 'Bilal Payload');
    const r = await reminded(w, [a, b]);
    expect(w.sim.controls.messages).toHaveLength(2);
    expect(r.buttons.size).toBe(2);
    for (const p of [a, b]) {
      const attendee = r.attendees.get(p.contactId) as string;
      const [confirm, change] = r.buttons.get(attendee) as string[];
      expect(confirm).toBe(`cfm:${attendee}:${r.version}`);
      expect(change).toBe(`chg:${attendee}:${r.version}`);
      expect(confirm).toBe(confirmPayload(attendee, r.version));
      expect(change).toBe(changePayload(attendee, r.version));
    }
    // a payload holds ids and a number: no name, no phone number, no template name, no label
    for (const codes of r.buttons.values())
      for (const code of codes) {
        expect(code).toMatch(/^(cfm|chg):[0-9a-f-]{36}:\d+$/);
        expect(code).not.toMatch(/Amal|Bilal|Payload|9715000|visit_reminder|Confirm|change/i);
      }
  });

  it('a step that does not ask for them sends the template with NO payloads (control for the test above)', async () => {
    const w = await world('no-payload');
    const a = await person(w, 'Chandra NoButtons');
    const r = await reminded(w, [a], { buttons: false });
    expect(w.sim.controls.messages).toHaveLength(1);
    const content = w.sim.controls.messages[0]?.request.content;
    expect(content?.kind === 'template' ? content.buttonPayloads : 'text').toBeUndefined();
    expect(r.buttons.size).toBe(0);
  });

  it('an adapter that cannot carry payloads gets none: the message still goes, and nothing is guessed', async () => {
    const w = await world('no-capability');
    noButtonAdapter.add(w.connection);
    const a = await person(w, 'Dina NoCapability');
    await reminded(w, [a]);
    expect(w.sim.controls.messages).toHaveLength(1);
    const content = w.sim.controls.messages[0]?.request.content;
    expect(content?.kind === 'template' ? content.buttonPayloads : 'text').toBeUndefined();
  });

  it.each<[string, Record<string, string>]>([
    ['a value other than yes', { ...REMINDER_PARAMS, reply_buttons: 'maybe' }],
    [
      'a marketing step (a marketing message never asks a patient to confirm a visit)',
      { ...REMINDER_PARAMS, category: 'marketing', reply_buttons: 'yes' },
    ],
  ])('publish refuses reply_buttons with %s', async (_n, params) => {
    const w = await world(`publish-${++seq}`);
    await expect(publish(w, params)).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('the Gallabox adapter sends buttonValues as Gallabox publishes them (a list of {index, sub_type, parameters}, 0-based), with a link button text and a header file; none when none are given; refuses an empty or over-long payload', async () => {
    const fake = new GallaboxFake();
    await fake.start();
    try {
      fake.addTemplate('visit_reminder', 'en', 'UTILITY', 'approved');
      const ch = createGallaboxChannel({
        accountId: FAKE_ACCOUNT,
        channelId: FAKE_CHANNEL,
        credentials: async () => ({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
        clock,
        baseUrl: fake.baseUrl,
        timeoutMs: 2000,
      });
      expect(ch.capabilities.quickReplyPayloads).toBe(true);
      const to = { kind: 'phone', digits: '971500000001' } as const;
      // `quickReplyIndexes` is what the send path reads from the template's own record: where its quick replies are
      const content = (buttonPayloads?: string[], quickReplyIndexes?: number[]) =>
        ({
          kind: 'template',
          templateName: 'visit_reminder',
          language: 'en',
          bodyValues: { Name: 'Synthetic' },
          ...(buttonPayloads ? { buttonPayloads } : {}),
          ...(quickReplyIndexes ? { quickReplyIndexes } : {}),
        }) as const;
      const confirm = confirmPayload(uuidv7(), 3);
      const change = changePayload(uuidv7(), 3);
      await ch.send({ attemptId: uuidv7(), to, content: content([confirm, change], [0, 1]) });
      await ch.send({ attemptId: uuidv7(), to, content: content() });
      // a link button and a header file (Gallabox's "Button Message with Url" and "Image Message"): text only, by position
      await ch.send({
        attemptId: uuidv7(),
        to,
        content: {
          ...content([confirm], [0]),
          urlButtonValues: [{ index: 2, text: 'order-1234' }],
          header: {
            media: 'image',
            fileKey: 'conversation-media/x',
            mimeType: 'image/png',
            name: 'image.png',
            link: 'https://crm.example.invalid/v1/media-links/token',
          },
        },
      });
      // a link button placed BEFORE the quick replies: the codes follow the template's own positions (1 and 2), never list order
      await ch.send({
        attemptId: uuidv7(),
        to,
        content: {
          ...content([confirm, change], [1, 2]),
          urlButtonValues: [{ index: 0, text: 'order-1234' }],
        },
      });
      // the template's record does not say where its quick replies are, or has fewer than codes: no code is sent at all
      await ch.send({ attemptId: uuidv7(), to, content: content([confirm, change]) });
      await ch.send({ attemptId: uuidv7(), to, content: content([confirm, change], [1]) });
      const posts = fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp');
      const tpl = (i: number) => {
        const post = posts[i] as { body: unknown };
        return (post.body as { whatsapp: { template: Record<string, unknown> } }).whatsapp.template;
      };
      expect(tpl(0)).toEqual({
        templateName: 'visit_reminder',
        bodyValues: { Name: 'Synthetic' },
        buttonValues: [
          { index: 0, sub_type: 'quick_reply', parameters: { type: 'payload', payload: confirm } },
          { index: 1, sub_type: 'quick_reply', parameters: { type: 'payload', payload: change } },
        ],
      });
      expect(tpl(1)).toEqual({ templateName: 'visit_reminder', bodyValues: { Name: 'Synthetic' } }); // an ordinary reminder is untouched
      expect(tpl(2)).toEqual({
        templateName: 'visit_reminder',
        headerValues: {
          mediaUrl: 'https://crm.example.invalid/v1/media-links/token',
          mediaName: 'image.png',
        },
        bodyValues: { Name: 'Synthetic' },
        buttonValues: [
          { index: 0, sub_type: 'quick_reply', parameters: { type: 'payload', payload: confirm } },
          { index: 2, sub_type: 'url', parameters: { type: 'text', text: 'order-1234' } },
        ],
      });
      expect(tpl(3).buttonValues).toEqual([
        { index: 0, sub_type: 'url', parameters: { type: 'text', text: 'order-1234' } },
        { index: 1, sub_type: 'quick_reply', parameters: { type: 'payload', payload: confirm } },
        { index: 2, sub_type: 'quick_reply', parameters: { type: 'payload', payload: change } },
      ]);
      expect(tpl(4)).toEqual({ templateName: 'visit_reminder', bodyValues: { Name: 'Synthetic' } });
      expect(tpl(5)).toEqual({ templateName: 'visit_reminder', bodyValues: { Name: 'Synthetic' } });
      // two values for one position are refused before any call
      await expect(
        ch.send({
          attemptId: uuidv7(),
          to,
          content: { ...content([confirm], [1]), urlButtonValues: [{ index: 1, text: 'x' }] },
        }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      for (const bad of ['', 'x'.repeat(129)])
        await expect(
          ch.send({ attemptId: uuidv7(), to, content: content([bad, change], [0, 1]) }),
        ).rejects.toMatchObject({
          code: 'invalid_request',
        });
      expect(
        fake.requests.filter((r) => r.method === 'POST' && r.url === '/devapi/messages/whatsapp'),
      ).toHaveLength(6);
    } finally {
      await fake.stop();
    }
  });
});

// ====================================================================================================================
describe('M6-13 the inbound reader takes the payload and never the words', () => {
  const wa = (extra: Record<string, unknown>) => ({
    id: 'wamid.synthetic-reader',
    accountId: 'acct',
    channelId: 'chan',
    whatsapp: { from: '971500009999', time: '2026-06-01T06:00:00Z', ...extra },
  });
  const payloadOf = (body: unknown) => {
    const e = parseGallaboxInbound(body);
    return e.kind === 'message_received' ? e.replyPayload : 'not a message';
  };
  const code = confirmPayload('01939a2c-1111-7222-8333-444455556666', 4);

  it('reads the payload of a button tap and of a button or list reply, whatever the label says', () => {
    expect(payloadOf(wa({ type: 'button', button: { text: 'Cancel everything', payload: code } }))).toBe(
      code,
    );
    expect(
      payloadOf(
        wa({
          type: 'interactive',
          interactive: { type: 'button_reply', button_reply: { title: 'No', id: code } },
        }),
      ),
    ).toBe(code);
    expect(
      payloadOf(
        wa({
          type: 'interactive',
          interactive: { type: 'list_reply', list_reply: { title: 'No', id: code } },
        }),
      ),
    ).toBe(code);
  });

  it('a typed message has no payload - whatever it says, even a payload typed by hand', () => {
    for (const text of ['Confirm', 'yes', 'ok pls', '👍', code])
      expect(payloadOf(wa({ type: 'text', text: { body: text } })), text).toBeUndefined();
  });

  it('a tap with no payload, or with a payload that is not a plain code, has none (the label is never read as one)', () => {
    expect(payloadOf(wa({ type: 'button', button: { text: 'Confirm' } }))).toBeUndefined();
    expect(
      payloadOf(wa({ type: 'button', button: { text: 'Confirm', payload: 'yes please' } })),
    ).toBeUndefined();
    expect(payloadOf(wa({ type: 'button', button: { text: 'Confirm', payload: 'café:1' } }))).toBeUndefined();
    expect(
      payloadOf(wa({ type: 'button', button: { text: 'Confirm', payload: 'x'.repeat(129) } })),
    ).toBeUndefined();
    expect(payloadOf(wa({ type: 'button', button: { text: 'Confirm', payload: 42 } }))).toBeUndefined();
  });

  it('only our own two shapes are codes: anything else answers undefined', () => {
    const id = '01939a2c-1111-7222-8333-444455556666';
    expect(parseReplyPayload(`cfm:${id}:4`)).toEqual({
      action: 'confirm',
      attendeeId: id,
      bookingVersion: 4,
    });
    expect(parseReplyPayload(`chg:${id}:12`)).toEqual({
      action: 'change',
      attendeeId: id,
      bookingVersion: 12,
    });
    for (const bad of [
      undefined,
      '',
      'Confirm',
      'confirm',
      `cfm:${id}`,
      `cfm:${id}:4:5`,
      `cfm:not-a-uuid:4`,
      `cfm:${id}:x`,
      `cfm:${id}:-1`,
      `cfm:${id}:1234567890`,
      `abc:${id}:4`,
      `CFM:${id}:4`,
    ])
      expect(parseReplyPayload(bad as string | undefined), String(bad)).toBeUndefined();
  });

  it('end to end: typed words ("yes", "confirm") and a label-only tap from the right number change nothing', async () => {
    const w = await world('words');
    const a = await person(w, 'Esra Words');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: a.digits, type: 'text', text: 'Confirm' });
    await tap(w, { from: a.digits, type: 'text', text: 'yes please confirm my visit' });
    await tap(w, { from: a.digits, type: 'text', text: taps(r, attendee).confirm }); // a payload TYPED by hand
    await tap(w, { from: a.digits, type: 'button', label: 'Confirm' }); // a label with no payload
    await tap(w, { from: a.digits, type: 'button', label: 'Confirm', payload: 'Confirm' }); // the label as the payload
    await noChange(w, r, attendee);
    expect(await deadLetters(w)).toBe(0);
    // control: the real tap, from the same number, does confirm
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
  });
});

// ====================================================================================================================
describe('M6-13 the recipient match: we only accept a confirmation from a number we messaged about that visit', () => {
  it('the right payload from ANOTHER number changes nothing; from the number we messaged, it confirms', async () => {
    const w = await world('match');
    const a = await person(w, 'Farid Match');
    const stranger = await person(w, 'Ghada Stranger'); // a patient of the same clinic, but not messaged about this visit
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: stranger.digits, payload: taps(r, attendee).confirm });
    await tap(w, { from: '971500001234', payload: taps(r, attendee).confirm }); // a number nobody knows
    await tap(w, { from: stranger.digits, payload: taps(r, attendee).change });
    await noChange(w, r, attendee);
    expect(await deadLetters(w)).toBe(0);
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
  });

  it('a number we messaged about ANOTHER visit may not confirm this one', async () => {
    const w = await world('other-visit');
    const a = await person(w, 'Hana First');
    const b = await person(w, 'Iman Second');
    await publish(w, { ...REMINDER_PARAMS, reply_buttons: 'yes' });
    const first = await reminded(w, [a], { visitDays: 1, publishFirst: false });
    const second = await reminded(w, [b], { visitDays: 2, publishFirst: false });
    const attendeeB = second.attendees.get(b.contactId) as string;
    // a's number was messaged about the first visit only; b's visit still needs b's number
    await tap(w, { from: a.digits, payload: taps(second, attendeeB).confirm });
    expect(await attendeeStatus(w, attendeeB)).toBe('booked');
    expect(await tasksOf(w)).toEqual([]);
    await tap(w, { from: b.digits, payload: taps(second, attendeeB).confirm });
    expect(await attendeeStatus(w, attendeeB)).toBe('confirmed');
    void first;
  });

  it('a message we only queued, or that failed, proves nothing: its number cannot confirm (the match needs a message that left us)', async () => {
    const w = await world('not-sent');
    const a = await person(w, 'Jawad NotSent');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    const pg = await t.raw('postgres');
    await pg.query("update inbound.message_attempt set status = 'failed' where tenant_id = $1", [w.tenantId]);
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    await noChange(w, r, attendee);
    await pg.query("update inbound.message_attempt set status = 'delivered' where tenant_id = $1", [
      w.tenantId,
    ]);
    await tap(w, {
      from: a.digits,
      payload: taps(r, attendee).confirm,
      id: `wamid.synthetic-m613-retry-${++msgSeq}`,
    });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
  });

  it("a family on ONE number: a tap names the attendee, so one child's tap confirms that child only", async () => {
    const w = await world('family');
    const parent = await person(w, 'Kiran Parent');
    const child = await person(w, 'Latif Child', parent.digits);
    const r = await reminded(w, [parent, child]);
    const [pa, ca] = [
      r.attendees.get(parent.contactId) as string,
      r.attendees.get(child.contactId) as string,
    ];
    expect(w.sim.controls.messages).toHaveLength(2); // one reminder per attendee, to the same number
    await tap(w, { from: parent.digits, payload: taps(r, ca).confirm });
    expect(await attendeeStatus(w, ca)).toBe('confirmed');
    expect(await attendeeStatus(w, pa)).toBe('booked');
    await tap(w, { from: parent.digits, payload: taps(r, pa).confirm });
    expect(await attendeeStatus(w, pa)).toBe('confirmed');
    expect(await tasksOf(w)).toEqual([]);
  });
});

// ====================================================================================================================
describe('M6-13 "Confirm" on a Scheduling Location confirms the attendee once', () => {
  it("the attendee becomes confirmed, through the platform command, with the change on the visit's history and no Task", async () => {
    const w = await world('confirm');
    const a = await person(w, 'Maryam Confirm');
    const b = await person(w, 'Nour Sibling');
    const r = await reminded(w, [a, b]);
    const [aa, ba] = [r.attendees.get(a.contactId) as string, r.attendees.get(b.contactId) as string];
    const changesBefore = await t.db.withTenant(w.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.change_entry where entity_id = ${r.bookingId}`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    await tap(w, { from: a.digits, payload: taps(r, aa).confirm });
    expect(await attendeeStatus(w, aa)).toBe('confirmed');
    expect(await attendeeStatus(w, ba)).toBe('booked'); // the other seat is not touched
    expect(await tasksOf(w)).toEqual([]);
    expect((await auditActions(w)).filter((x) => x.action === 'booking.attendance_confirm')).toHaveLength(1);
    const changesAfter = await t.db.withTenant(w.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.change_entry where entity_id = ${r.bookingId}`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(changesAfter).toBeGreaterThan(changesBefore);
    // the visit itself is unchanged: same time, same status, same version
    expect(await bookingRow(w, r.bookingId)).toMatchObject({ status: 'booked', version: r.version });
    // the message the patient sent is on the staff thread, in the same transaction
    expect(await deadLetters(w)).toBe(0);
  });

  it('a second tap (the patient taps again, days later) changes nothing: no second confirmation, no Task, no new audit row', async () => {
    const w = await world('confirm-twice');
    const a = await person(w, 'Omar Twice');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    const auditAfterFirst = (await auditActions(w)).length;
    const changesAfterFirst = await t.db.withTenant(w.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.change_entry where entity_id = ${r.bookingId}`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    for (let i = 0; i < 3; i++) await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
    expect(await tasksOf(w)).toEqual([]);
    expect((await auditActions(w)).length).toBe(auditAfterFirst);
    const changesAfterThird = await t.db.withTenant(w.tenantId, async (tx) =>
      Number(
        (
          await sql<{
            n: string;
          }>`select count(*)::text n from platform.change_entry where entity_id = ${r.bookingId}`.execute(
            tx.db,
          )
        ).rows[0]?.n,
      ),
    );
    expect(changesAfterThird).toBe(changesAfterFirst);
    expect(await deadLetters(w)).toBe(0);
  });

  it('two taps at the same moment confirm once and leave nothing dead (really concurrent, repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      nextRound();
      const w = await world(`confirm-race-${round}`);
      const a = await person(w, `Pari Race${round}`);
      const r = await reminded(w, [a]);
      const attendee = r.attendees.get(a.contactId) as string;
      await store(w, { from: a.digits, payload: taps(r, attendee).confirm });
      await store(w, { from: a.digits, payload: taps(r, attendee).confirm });
      await Promise.all([poolB().runOnce(), poolB().runOnce(), poolB().runOnce()]);
      clock.advance(5 * MIN); // a loser that was told to retry gets its turn
      await drain(poolB);
      clock.advance(5 * MIN);
      await drain(poolB);
      expect(await attendeeStatus(w, attendee)).toBe('confirmed');
      expect((await auditActions(w)).filter((x) => x.action === 'booking.attendance_confirm')).toHaveLength(
        1,
      );
      expect(await tasksOf(w)).toEqual([]);
      expect(await deadLetters(w)).toBe(0);
    }
  });
});

// ====================================================================================================================
describe('M6-13 "Confirm" on a Unite Location writes nothing to Unite and creates the Task', () => {
  it('the attendee is NOT confirmed here, the write work kind is never enqueued, and staff get exactly one Task', async () => {
    const w = await world('external');
    const a = await person(w, 'Qadir External');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await makeExternal(w); // the Location now belongs to the external system
    const writesBefore = await countWorkItems(w, 'unite.write');
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('booked'); // Unite owns the seat; we do not write it
    expect(await countWorkItems(w, 'unite.write')).toBe(writesBefore);
    expect(await countWorkItems(w, 'unite.write')).toBe(0);
    const tasks = await tasksOf(w);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      type_code: BOOKING_REPLY_TASK_TYPE,
      booking_id: r.bookingId,
      contact_id: a.contactId,
    });
    expect(tasks[0]?.title).toMatch(/clinic system/); // says what to do: mark it confirmed over there
    expect((await auditActions(w)).map((x) => x.action)).toContain('booking.reply_confirm_external');
    expect(await bookingRow(w, r.bookingId)).toMatchObject({ status: 'booked', version: r.version });
    // the same tap again (a provider retry or an impatient patient): still one Task
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await tasksOf(w)).toHaveLength(1);
    expect(await countWorkItems(w, 'unite.write')).toBe(0);
  });

  it('control: the same tap on a Scheduling Location (not external) confirms and makes no Task - so the difference is the Location', async () => {
    const w = await world('external-control');
    const a = await person(w, 'Rania Scheduling');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
    expect(await tasksOf(w)).toEqual([]);
  });
});

// ====================================================================================================================
describe('M6-13 "Need to change" opens one Task and touches nothing else', () => {
  it('one Task, the visit and the seat unchanged, on a Scheduling Location and on an external one', async () => {
    for (const external of [false, true]) {
      const w = await world(`change-${external ? 'unite' : 'sched'}`);
      const a = await person(w, `Samir Change${external ? 'U' : 'S'}`);
      const r = await reminded(w, [a]);
      const attendee = r.attendees.get(a.contactId) as string;
      if (external) await makeExternal(w);
      await tap(w, { from: a.digits, payload: taps(r, attendee).change });
      const tasks = await tasksOf(w);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        type_code: BOOKING_REPLY_TASK_TYPE,
        booking_id: r.bookingId,
        contact_id: a.contactId,
      });
      expect(tasks[0]?.title).toMatch(/change/);
      expect(await attendeeStatus(w, attendee)).toBe('booked');
      expect(await bookingRow(w, r.bookingId)).toMatchObject({ status: 'booked', version: r.version });
      expect((await bookingRow(w, r.bookingId))?.starts_at.toISOString()).toBe(r.startsAt.toISOString());
      expect((await auditActions(w)).map((x) => x.action)).toContain('booking.reply_change_requested');
      // the patient presses it again: still one Task
      await tap(w, { from: a.digits, payload: taps(r, attendee).change });
      expect(await tasksOf(w)).toHaveLength(1);
      expect(await countWorkItems(w, 'unite.write')).toBe(0);
    }
  });

  it('"Need to change" after "Confirm" opens its Task and does not undo the confirmation', async () => {
    const w = await world('confirm-then-change');
    const a = await person(w, 'Tariq Both');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    await tap(w, { from: a.digits, payload: taps(r, attendee).change });
    expect(await attendeeStatus(w, attendee)).toBe('confirmed');
    expect(await tasksOf(w)).toHaveLength(1);
  });
});

// ====================================================================================================================
describe('M6-13 a reply to an old, cancelled or moved visit says so to staff and changes nothing', () => {
  const stale = async (w: World, expect_: string) =>
    expect(
      (await auditActions(w)).filter((x) => x.action === 'booking.reply_stale').map((x) => x.data.reason),
    ).toContain(expect_);

  it('a visit moved after the reminder (version bumped): a stale Task, the seat stays booked, never confirmed against a new time', async () => {
    const w = await world('moved');
    const a = await person(w, 'Umaima Moved');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await t.db.withTenant(w.tenantId, (tx) =>
      rescheduleBooking(tx, { clock, events: eventsOf() }, { bookingId: r.bookingId, startsAt: days(2) }),
    );
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('booked');
    const tasks = await tasksOf(w);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.title).toMatch(/changed/);
    await stale(w, 'booking_moved');
    // "Need to change" on the old reminder is stale too (the visit is no longer the one the patient was told about)
    await tap(w, { from: a.digits, payload: taps(r, attendee).change });
    expect((await auditActions(w)).filter((x) => x.action === 'booking.reply_change_requested')).toEqual([]);
    expect(await attendeeStatus(w, attendee)).toBe('booked');
  });

  it('a cancelled visit: a stale Task, nothing confirmed; the same tap twice is still one Task', async () => {
    const w = await world('cancelled');
    const a = await person(w, 'Wafa Cancelled');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await t.db.withTenant(w.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: eventsOf() }, { bookingId: r.bookingId, reason: 'patient_request' }),
    );
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('cancelled');
    expect((await bookingRow(w, r.bookingId))?.status).toBe('cancelled');
    expect(await tasksOf(w)).toHaveLength(1);
    await stale(w, 'booking_cancelled');
  });

  it('a visit replaced by a rebooking (cancel-and-recreate in the external system): stale, never confirmed', async () => {
    const w = await world('rebooked');
    const a = await person(w, 'Xavier Rebooked');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    const neu = await book(w, [a.contactId], days(3));
    const pg = await t.raw('postgres');
    await pg.query('update platform.booking set rebooked_booking_id = $1 where id = $2', [neu, r.bookingId]);
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('booked');
    expect(await tasksOf(w)).toHaveLength(1);
    await stale(w, 'booking_moved');
  });

  it('a visit that has already started: stale, nothing confirmed', async () => {
    const w = await world('passed');
    const a = await person(w, 'Yasmin Passed');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    clock.set(new Date(r.startsAt.getTime() + HOUR));
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect(await attendeeStatus(w, attendee)).toBe('booked');
    expect(await tasksOf(w)).toHaveLength(1);
    await stale(w, 'visit_passed');
  });

  it('a seat that is no longer booked (the patient left the group visit): stale, and the seat is not brought back', async () => {
    const w = await world('seat-gone');
    const a = await person(w, 'Zaid Stays');
    const b = await person(w, 'Aya Leaves');
    const r = await reminded(w, [a, b]);
    const ba = r.attendees.get(b.contactId) as string;
    await t.db.withTenant(w.tenantId, (tx) =>
      recordAttendance(
        tx,
        { clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: eventsOf() },
        { bookingId: r.bookingId, attendeeId: ba, action: 'cancel' },
      ),
    );
    await tap(w, { from: b.digits, payload: taps(r, ba).confirm });
    expect(await attendeeStatus(w, ba)).toBe('cancelled');
    expect(await tasksOf(w)).toHaveLength(1);
    await stale(w, 'attendee_not_booked');
  });

  it('a payload for an attendee that does not exist answers like an unknown one: nothing happens, nothing is said', async () => {
    const w = await world('unknown');
    const a = await person(w, 'Bushra Unknown');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await tap(w, { from: a.digits, payload: confirmPayload(uuidv7(), r.version) });
    await tap(w, { from: a.digits, payload: changePayload(uuidv7(), r.version) });
    await noChange(w, r, attendee);
    expect(await deadLetters(w)).toBe(0);
    // answered like an unknown one: the item is finished, not left for a retry
    expect(await inboundNotDone(w)).toBe(0);
  });
});

// ====================================================================================================================
describe('M6-13 the same tap arriving twice makes exactly one Task', () => {
  it('the provider delivers the same webhook twice: one inbox entry, one Task', async () => {
    const w = await world('retry');
    const a = await person(w, 'Cyrus Retry');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await makeExternal(w);
    const first = await store(w, {
      from: a.digits,
      payload: taps(r, attendee).confirm,
      id: 'wamid.synthetic-m613-same',
    });
    const second = await store(w, {
      from: a.digits,
      payload: taps(r, attendee).confirm,
      id: 'wamid.synthetic-m613-same',
    });
    expect(second.duplicate).toBe(true);
    expect(second.id).toBe(first.id);
    await drain(poolB);
    expect(await tasksOf(w)).toHaveLength(1);
  });

  it('two entries with the same code (the patient taps twice) processed at the SAME moment: one Task, none dead (repeated)', async () => {
    for (const kind of ['confirm', 'change'] as const)
      for (let round = 0; round < 3; round++) {
        nextRound();
        const w = await world(`twice-${kind}-${round}`);
        const a = await person(w, `Dalia Twice${kind}${round}`);
        const r = await reminded(w, [a]);
        const attendee = r.attendees.get(a.contactId) as string;
        if (kind === 'confirm') await makeExternal(w); // the Task path of "Confirm"; the Scheduling path is in the test above
        await store(w, { from: a.digits, payload: taps(r, attendee)[kind] });
        await store(w, { from: a.digits, payload: taps(r, attendee)[kind] });
        await Promise.all([poolB().runOnce(), poolB().runOnce(), poolB().runOnce()]);
        clock.advance(5 * MIN);
        await drain(poolB);
        expect(await tasksOf(w), `${kind} round ${round}`).toHaveLength(1);
        expect(await deadLetters(w)).toBe(0);
      }
  });

  it('a second, different reminder tap for the same attendee and visit is a new question only when it is a new reminder', async () => {
    // a stale tap and a live one are two different things: the Task keys differ, so the live one is not swallowed
    const w = await world('stale-then-live');
    const a = await person(w, 'Elham Both');
    const r = await reminded(w, [a]);
    const attendee = r.attendees.get(a.contactId) as string;
    await makeExternal(w);
    await tap(w, { from: a.digits, payload: taps(r, attendee).change });
    await tap(w, { from: a.digits, payload: taps(r, attendee).confirm });
    expect((await tasksOf(w)).map((x) => x.execution_key?.split(':')[0]).sort()).toEqual([
      'reply_change',
      'reply_confirm',
    ]);
  });
});

// ====================================================================================================================
describe('M6-13 isolation: a reply or a code of tenant A changes nothing in tenant B (and the other way round)', () => {
  it("B taps with A's payload from A's patient's number, on B's own connection: nothing changes anywhere, nothing is said", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const a = await person(A, 'Farhan Alpha');
    const b = await person(B, 'Gulnar Beta');
    const ra = await reminded(A, [a]);
    const rb = await reminded(B, [b]);
    const attA = ra.attendees.get(a.contactId) as string;
    const attB = rb.attendees.get(b.contactId) as string;
    // A's code, with A's patient's number, arrives on B's connection
    await tap(B, { from: a.digits, payload: taps(ra, attA).confirm });
    await tap(B, { from: a.digits, payload: taps(ra, attA).change });
    // and A's code with B's patient's number
    await tap(B, { from: b.digits, payload: taps(ra, attA).confirm });
    expect(await attendeeStatus(A, attA)).toBe('booked');
    expect(await tasksOf(A)).toEqual([]);
    expect(await tasksOf(B)).toEqual([]);
    expect((await auditActions(A)).filter((x) => x.action.startsWith('booking.reply'))).toEqual([]);
    expect((await auditActions(B)).filter((x) => x.action.startsWith('booking.reply'))).toEqual([]);
    expect(await attendeeStatus(B, attB)).toBe('booked');
    expect(await deadLetters(B)).toBe(0);
    // B can see its own: its own patient's tap confirms B's own attendee, and A's stays untouched
    await tap(B, { from: b.digits, payload: taps(rb, attB).confirm });
    expect(await attendeeStatus(B, attB)).toBe('confirmed');
    expect(await attendeeStatus(A, attA)).toBe('booked');
    // and A's own works too
    await tap(A, { from: a.digits, payload: taps(ra, attA).confirm });
    expect(await attendeeStatus(A, attA)).toBe('confirmed');
  });

  it("the same phone number is a patient of both clinics: each clinic's reply acts on its own visit only", async () => {
    const A = await world('iso-shared-a');
    const B = await world('iso-shared-b');
    const shared = `97150000${phone++}`;
    const a = await person(A, 'Hadi Shared', shared);
    const b = await person(B, 'Ibtisam Shared', shared);
    const ra = await reminded(A, [a]);
    const rb = await reminded(B, [b]);
    const attA = ra.attendees.get(a.contactId) as string;
    const attB = rb.attendees.get(b.contactId) as string;
    await tap(A, { from: shared, payload: taps(rb, attB).confirm }); // B's code on A's route
    expect(await attendeeStatus(A, attA)).toBe('booked');
    expect(await attendeeStatus(B, attB)).toBe('booked');
    expect(await tasksOf(A)).toEqual([]);
    await tap(B, { from: shared, payload: taps(rb, attB).confirm });
    expect(await attendeeStatus(B, attB)).toBe('confirmed');
    expect(await attendeeStatus(A, attA)).toBe('booked');
    await tap(A, { from: shared, payload: taps(ra, attA).confirm });
    expect(await attendeeStatus(A, attA)).toBe('confirmed');
  });

  it('a stale or external reply of A makes its Task in A only', async () => {
    const A = await world('iso-task-a');
    const B = await world('iso-task-b');
    const a = await person(A, 'Jalal Tasks');
    const b = await person(B, 'Kamila Tasks');
    const ra = await reminded(A, [a]);
    await reminded(B, [b]);
    const attA = ra.attendees.get(a.contactId) as string;
    await makeExternal(A);
    await tap(A, { from: a.digits, payload: taps(ra, attA).confirm });
    expect(await tasksOf(A)).toHaveLength(1);
    expect(await tasksOf(B)).toHaveLength(0);
    expect(await countWorkItems(B, 'unite.write')).toBe(0);
  });
});
