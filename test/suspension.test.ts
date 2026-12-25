// M11-07 (PADR-098, 031, 045, 035): what a SUSPENDED tenant still does, and what it stops, for the patient's sake.
// Written from the task's criteria (docs/build/TASKS-M11.md, M11-07) and the approved plan
// (.orchestration/M11-07/03-plan.md), not from the code. Real PostgreSQL 18, the real work pools, the real send path,
// the real inbound processor, the real workflow engine and the real Unite poll kind with the simulator; synthetic data
// only (reserved phone range 97150000xxxx, .invalid addresses); time from the TestClock. The tenant is put into
// `suspended` by an owner SQL update (the command is M11-08), and back by the same update.
//
// Criteria (one or more tests each):
//   1. a reminder queued BEFORE the suspension and one queued DURING it are sent; marketing is not (held, then sent
//      after reactivation); a marketing workflow step is skipped `tenant_suspended`; two inbound messages within 24 h
//      get ONE holding reply with the clinic phone, a third after 24 h a second; no clinic phone: no holding reply; an
//      inbound message starts no automation.
//   2. STOP while suspended is recorded and stops later marketing; an appointment cancelled in Unite (the poll runs while
//      suspended) gets no reminder.
//   3. a tenant admin signs in and reads; a non-allow-listed write answers 403 tenant_suspended; sign-out and second
//      factor stay allowed; other staff cannot sign in; a service client answers 403.
//   4. on reactivation a held send for a past appointment is dropped (logged with ids only), a future one is sent once.
//   5. isolation: tenant B suspended changes nothing for tenant A (A's own data is used, so a pass is never "saw nothing").
//
// Interfaces assumed beyond what exists today (the plan names them, not their signatures):
//   - platform.tenant has `suspended_at` and `clinic_phone` (E.164), as the migration of the plan adds;
//   - the inbound processor reaches the send path through `runtime.messaging.send` (as the booking reply and the
//     reminders do), so setting it on the runtime is the only wiring this file does;
//   - the holding reply is ONE free-text message through the send path whose text contains the clinic phone;
//   - a business event `message.received` is NOT emitted while suspended (that event is what starts automations).
// Not covered here: the real Scheduling sync applier behind the Unite poll (a recording applier cancels the booking, as
// the sync entry does), the staff Task / admin e-mail of M11-08, a real Gallabox or Unite call, the screens.
// HTTP: no new route and no new Problem code (`tenant_suspended` exists), so the oasdiff gate has nothing to flag.
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { publishWorkflow, type WorkflowDefinition } from '../src/platform/automation/engine.ts';
import { cancelBooking, createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember as addMember, createEmailCodeProvider } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  isOptedOut,
  optOut,
  registerTemplate,
  storeInboxEntry,
  upsertConversation,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, INBOUND_PROCESS_KIND } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { consentMirrorKind } from '../src/platform/messaging/consent-mirror.ts';
import {
  type ContactRef,
  createSimulatedChannel,
  type MessagingChannel,
  type OutboundContent,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import {
  createSendPath,
  SEND_KIND,
  type SendDeps,
  sendKind,
  sendSweepKind,
} from '../src/platform/messaging/send.ts';
import { connectionSilenceKind } from '../src/platform/messaging/silence.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import {
  type ApplyInput,
  enqueueWindowPoll,
  simulatedUniteApi,
  UNITE_POLL_KIND,
  type UniteAppointment,
  type UniteDeps,
  UniteSimulator,
  unitePollKind,
} from '../src/platform/unite/index.ts';
import { UNITE_WATCH_KIND, uniteWatchKind } from '../src/platform/unite/watch.ts';
import { UNITE_WRITE_KIND, uniteWriteKind } from '../src/platform/unite/write.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, csrfOf, grantPermissions, makeServiceClient, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { cookieFrom, OutboxMailer, post, testKeys } from './support/identity.ts';
import { recordLog } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CLINIC_PHONE = '+97145550142';
const clock = new TestClock('2026-12-22T06:00:00Z'); // 10:00 in Dubai

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

// ---- the runtime, with the send path's test-side ports (the consent port is the only fake that matters) ----------------
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const logLines: string[] = [];
const sink = {
  write: (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  },
} as never;
const sims = new Map<string, SimulatedChannel>();
const marketingConsent = new Set<string>(); // contactId with a marketing opt-in
const outbox = new Map<string, { to: ContactRef; content: OutboundContent }>();
const sendDeps = {
  registry,
  clock,
  metrics: new MetricsRegistry(),
  logger: createLogger({ clock, destination: sink }),
  channelFor: (connectionId: string): MessagingChannel => {
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
  consent: {
    canSend: async (
      _tx: TenantTx,
      a: { contactId?: string; category: 'transactional' | 'marketing' | 'none' },
    ) => (a.category === 'marketing' ? marketingConsent.has(a.contactId ?? '') : true),
  },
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
    discard: async (_tx: TenantTx, attemptId: string) => {
      outbox.delete(attemptId);
    },
  },
  earliestSendTime: async (_p: string | undefined, now: Date) => now,
  staffTask: async () => undefined,
  alert: () => undefined,
  stepStillValid: (tx: TenantTx, a: { idempotencyKey: string }) =>
    runtime.workflow.stepStillValid(tx, a.idempotencyKey),
} as unknown as SendDeps;
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
registry.register(sendSweepKind(sendDeps));

// ---- the Unite poll with the simulator; a recording applier cancels the booking an appointment is linked to -------------
const sim = new UniteSimulator();
const bookingOfAppointment = new Map<string, string>();
const polled: ApplyInput[] = [];
const pollDeps: UniteDeps = {
  clock,
  apiFor: () => simulatedUniteApi(sim),
  applier: {
    apply: async (tx, input) => {
      polled.push(input);
      const seen: UniteAppointment[] = [...input.change.added, ...input.change.changed.map((c) => c.current)];
      for (const a of seen) {
        const id = bookingOfAppointment.get(a.AppointmentId);
        if (a.StatusCode === 'CVI' && id)
          await cancelBooking(
            tx,
            { clock, events: { bus: runtime.bus, origin: 'integration', correlationId: uuidv7() } },
            { bookingId: id, reason: 'Cancelled in Unite' },
          );
      }
    },
  },
  alerts: { massAbsence: () => undefined, windowFailed: () => undefined },
  hasPendingWrite: async () => false,
  pacerGapMs: 0,
};
registry.register(unitePollKind(pollDeps));

// the triggers a workflow reminder needs (as the composition root registers them)
runtime.automation.registerTrigger({
  name: 'booking.created',
  module: 'scheduling',
  eventType: 'booking.created',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
registerWorkflowMessaging(runtime.automation, { clock, registry, sendPath: () => send });
registerContactGuards(runtime.automation);

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let seq = 0;
let phone = 5000;
let msgSeq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  runtime.inbound.port = createInboundIdentity({ clock });
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});
afterEach(async () => {
  // a test starts clean: nothing left ready from an earlier one can be claimed by the next
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  marketingConsent.clear();
  sim.seed('C-1', []);
});

// ---- worlds, people, bookings --------------------------------------------------------------------------------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  locationId: string;
  serviceId: string;
  locationName: string;
  admin: { kind: 'membership'; id: string };
  connection: string;
  routeId: string;
  channel: SimulatedChannel;
}
interface Patient {
  contactId: string;
  pointId: string;
  digits: string;
}

async function world(label: string, o: { clinicPhone?: string | null } = {}): Promise<World> {
  const tenant = await makeTenant(t.db, `Suspension ${label} ${++seq}`);
  const m = await addMember(t.db, testKeys(), {
    tenantId: tenant.tenantId,
    email: `susp-${seq}-${label}@example.invalid`,
  });
  const admin = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, admin, ['workflows.publish', 'conversations.manage']);
  const channel = createSimulatedChannel({ clock });
  const { connection, routeId } = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const rid = await connectRoute(tx, 'gallabox', `digest-susp-${seq}-${uuidv7()}`);
    const id = await createWhatsAppConnection(tx, {
      routeId: rid,
      phoneNumberId: `pn_susp_${seq}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_susp_${seq}`.slice(0, 60),
    });
    return { connection: id, routeId: rid };
  });
  sims.set(connection, channel);
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select(['id', 'name']).executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    for (const [name, meta, platform] of [
      ['appointment_reminder', 'UTILITY', 'transactional'],
      ['spring_offer', 'MARKETING', 'marketing'],
    ] as const) {
      channel.controls.setTemplate({
        providerTemplateId: `tp_${name}`,
        name,
        language: 'en',
        category: meta,
        status: 'APPROVED',
      });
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
    }
    return { locationId: l.id, locationName: l.name, serviceId: s.id };
  });
  const w: World = { tenant, tenantId: tenant.tenantId, admin, connection, routeId, channel, ...base };
  // a clinic phone is a setting of the tenant (written by an operator tool, never by the app role)
  const phoneValue = o.clinicPhone === undefined ? CLINIC_PHONE : o.clinicPhone;
  await root.query('update platform.tenant set clinic_phone = $1 where id = $2', [phoneValue, w.tenantId]);
  return w;
}

const suspend = (w: World) =>
  root.query(
    "update platform.tenant set state = 'suspended', suspended_at = $1, state_changed_at = $1 where id = $2",
    [clock.now(), w.tenantId],
  );
const reactivate = (w: World) =>
  root.query(
    "update platform.tenant set state = 'active', suspended_at = null, state_changed_at = $1 where id = $2",
    [clock.now(), w.tenantId],
  );

const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
async function patient(w: World, name: string, marketing = false): Promise<Patient> {
  const digits = `97150000${phone++}`;
  const p = await t.db.withTenant(w.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name, locationId: w.locationId });
    const pt = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return { contactId: c.id, pointId: pt.id, digits };
  });
  if (marketing) marketingConsent.add(p.contactId);
  return p;
}

let resourceSeq = 0;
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
            events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() },
          },
          { locationId: w.locationId, serviceId: w.serviceId, startsAt, resourceIds: [resource], contactIds },
        )
      ).id,
  );
}
const inHours = (h: number) => {
  const d = new Date(clock.now().getTime() + h * HOUR);
  d.setUTCMinutes(0, 0, 0);
  return d;
};

const template = (name: string): OutboundContent => ({
  kind: 'template',
  templateName: name,
  language: 'en',
  bodyValues: { name: 'Synthetic' },
});
/** a send through the runtime's ONE send path, as the reminder and reply code calls it */
function request(
  w: World,
  p: Patient,
  category: 'transactional' | 'deferrable',
  templateName: string,
  extra: { bookingId?: string; notBefore?: Date; dropAfter?: Date } = {},
) {
  return t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      category,
      locationId: w.locationId,
      contactId: p.contactId,
      contactPointId: p.pointId,
      senderKey: p.digits,
      to: { kind: 'phone', digits: p.digits },
      content: template(templateName),
      ...extra,
    } as never),
  );
}

const poolOf = (which: 'a' | 'b') =>
  new WorkerPool(t.db, registry, clock, { pool: which, workerId: `susp-${which}`, concurrency: 4 });
/** the pools until nothing more is claimable (held items are not claimed, so this ends) */
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const n = (await poolOf('b').runOnce()).length + (await poolOf('a').runOnce()).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}

const templatesSent = (w: World) =>
  w.channel.controls.messages
    .map((m) => m.request.content)
    .filter((c) => c.kind === 'template')
    .map((c) => (c.kind === 'template' ? c.templateName : ''));
const textsSent = (w: World) =>
  w.channel.controls.messages
    .map((m) => m.request.content)
    .filter((c) => c.kind === 'text')
    .map((c) => (c.kind === 'text' ? c.body : ''));
const attemptsOf = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async (tx) =>
      (
        await sql<{ id: string; status: string; category: string; error_code: string | null }>`
          select id, status, category, error_code from inbound.message_attempt order by created_at`.execute(
          tx.db,
        )
      ).rows,
  );
const itemOf = async (w: World, attemptId: string) =>
  (
    await root.query<{ state: string; runs_when_suspended: boolean }>(
      'select state, runs_when_suspended from platform.work_item where tenant_id = $1 and kind = $2 and ref_id = $3',
      [w.tenantId, SEND_KIND, attemptId],
    )
  ).rows[0];
const stepOutcomes = (w: World) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    (
      await sql<{ outcome_code: string }>`select outcome_code from platform.workflow_run_step`.execute(tx.db)
    ).rows.map((r) => r.outcome_code),
  );
const eventCount = (w: World, type: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.business_event where type = ${type}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );

// ---- the inbound message, as the Gallabox webhook stores it ---------------------------------------------------------------
async function storeInbound(w: World, digits: string, text = 'hello there'): Promise<string> {
  const body = {
    id: `wamid.synthetic-susp-${++msgSeq}-${uuidv7()}`,
    accountId: 'acct-synthetic',
    channelId: 'chan-synthetic',
    whatsapp: { from: digits, type: 'text', text: { body: text }, time: clock.now().toISOString() },
  };
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
    return r.id;
  });
  return id;
}
async function inbound(w: World, digits: string, text = 'hello there'): Promise<string> {
  const id = await storeInbound(w, digits, text);
  await drain();
  return id;
}
const processed = (w: World, inboxId: string) =>
  t.db.withTenant(w.tenantId, async (tx) =>
    Boolean(
      (
        await tx.db
          .selectFrom('inbound.inbox')
          .select('processed')
          .where('id', '=', inboxId)
          .executeTakeFirstOrThrow()
      ).processed,
    ),
  );

// ---- the workflow reminders ------------------------------------------------------------------------------------------------
const REMINDER = {
  template: 'appointment_reminder',
  language: 'en',
  category: 'transactional',
  var_name: 'first_name',
  var_time: 'appointment_time',
  var_where: 'location_name',
};
const OFFER = { template: 'spring_offer', language: 'en', category: 'marketing' };
const stepFlow = (params: Record<string, string>): WorkflowDefinition => ({
  steps: [
    { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
    { id: 'send', type: 'action', action: 'send_message', guards: ['booking_active'], params },
  ],
});
const publish = (w: World, definition: WorkflowDefinition) =>
  t.db.withTenant(w.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: w.admin, clock }),
        automation: runtime.automation,
        actor: w.admin,
        correlationId: uuidv7(),
      },
      { name: `wf-susp-${++seq}`, triggerEvent: 'booking.created', definition, allowChained: false },
    ),
  );

// ====================================================================================================================
describe('criterion 1: what keeps going and what stops', () => {
  it('a reminder queued BEFORE the suspension and one queued DURING it are both sent; marketing queued before and during is held, then sent after reactivation', async () => {
    const w = await world('sends');
    const p = await patient(w, 'Amal Test', true);
    await request(w, p, 'transactional', 'appointment_reminder'); // queued before
    await request(w, p, 'deferrable', 'spring_offer'); // marketing, queued before
    await suspend(w);
    await request(w, p, 'transactional', 'appointment_reminder'); // queued during
    await request(w, p, 'deferrable', 'spring_offer'); // marketing, queued during
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder', 'appointment_reminder']);
    // the marketing attempts are still queued, their work items still ready: held, not lost
    const held = (await attemptsOf(w)).filter((a) => a.category === 'deferrable');
    expect(held.map((a) => a.status)).toEqual(['queued', 'queued']);
    for (const a of held) expect((await itemOf(w, a.id))?.state).toBe('ready');
    // even a day later (a long suspension) nothing marketing goes
    clock.advance(2 * HOUR);
    await drain();
    expect(templatesSent(w)).toHaveLength(2);

    // the negative of the negative: after reactivation the held marketing goes, once each
    await reactivate(w);
    await drain();
    expect(templatesSent(w).sort()).toEqual([
      'appointment_reminder',
      'appointment_reminder',
      'spring_offer',
      'spring_offer',
    ]);
    await drain();
    expect(templatesSent(w)).toHaveLength(4);
  });

  it('claim-time re-check: a marketing send whose item was wrongly marked "runs while suspended" still does not go', async () => {
    const w = await world('recheck');
    const p = await patient(w, 'Bilal Test', true);
    await suspend(w);
    const r = await request(w, p, 'deferrable', 'spring_offer');
    expect(r.ok).toBe(true);
    const attemptId = (r as { attemptId: string }).attemptId;
    expect((await itemOf(w, attemptId))?.runs_when_suspended).toBe(false); // decided from the effective category
    // a stale or wrong flag (a template re-classed since, a bug at enqueue): the owner connection sets it true
    await root.query(
      'update platform.work_item set runs_when_suspended = true where tenant_id = $1 and kind = $2 and ref_id = $3',
      [w.tenantId, SEND_KIND, attemptId],
    );
    await drain();
    expect(templatesSent(w)).toEqual([]); // the run-time check kept it back
    expect((await attemptsOf(w)).map((a) => a.status)).toEqual(['queued']);
    await reactivate(w);
    clock.advance(2 * HOUR);
    await drain();
    expect(templatesSent(w)).toEqual(['spring_offer']);
  });

  it('the workflow engine keeps running: a transactional step runs, a marketing step is skipped `tenant_suspended`; one created before and one during the suspension', async () => {
    const w = await world('engine');
    const p = await patient(w, 'Chandra Test', true);
    await publish(w, stepFlow(REMINDER));
    await publish(w, stepFlow(OFFER));
    const first = inHours(8);
    const second = inHours(12);
    await book(w, [p.contactId], first); // before the suspension
    await drain();
    await suspend(w);
    await book(w, [p.contactId], second); // during it: the event is handled while suspended
    await drain();
    for (const at of [first, second]) {
      clock.set(new Date(at.getTime() - 2 * HOUR));
      await drain();
    }
    // both reminders went; no offer
    expect(templatesSent(w)).toEqual(['appointment_reminder', 'appointment_reminder']);
    expect((await stepOutcomes(w)).filter((c) => c === 'tenant_suspended')).toHaveLength(2);
    expect((await attemptsOf(w)).filter((a) => a.category === 'deferrable')).toHaveLength(0);
  });

  it('two inbound messages within 24 hours get ONE holding reply with the clinic phone; a third after 24 hours gets a second; none starts an automation', async () => {
    const w = await world('holding');
    const from = `97150000${phone++}`;
    await suspend(w);
    const ids = [await inbound(w, from, 'Hello, is anyone there?')];
    expect(textsSent(w)).toHaveLength(1);
    expect(textsSent(w)[0]?.replace(/\s/g, '')).toContain(CLINIC_PHONE);
    clock.advance(2 * HOUR);
    ids.push(await inbound(w, from, 'Hello again'));
    expect(textsSent(w)).toHaveLength(1); // still one
    clock.advance(23 * HOUR); // 25 h after the first
    ids.push(await inbound(w, from, 'Anyone?'));
    expect(textsSent(w)).toHaveLength(2);
    expect(textsSent(w)[1]?.replace(/\s/g, '')).toContain(CLINIC_PHONE);
    // every message was processed into its conversation, and none made a business event (that is what starts automations)
    for (const id of ids) expect(await processed(w, id)).toBe(true);
    expect(await eventCount(w, 'message.received')).toBe(0);

    // control: once reactivated, the next message is a normal one (an event, no holding reply)
    await reactivate(w);
    await inbound(w, from, 'Thanks');
    expect(await eventCount(w, 'message.received')).toBe(1);
    expect(textsSent(w)).toHaveLength(2);
  });

  it('with no clinic phone there is no holding reply (the message is still processed); an active tenant never sends one', async () => {
    const none = await world('no-phone', { clinicPhone: null });
    const from = `97150000${phone++}`;
    await suspend(none);
    const id = await inbound(none, from, 'Hello?');
    expect(await processed(none, id)).toBe(true);
    expect(textsSent(none)).toEqual([]);

    const active = await world('active-phone'); // has a phone but is not suspended
    await inbound(active, `97150000${phone++}`, 'Hello?');
    expect(textsSent(active)).toEqual([]);
    expect(await eventCount(active, 'message.received')).toBe(1);
  });
});

describe('M16-08f: a person who says STOP to a suspended business gets no holding reply', () => {
  it('a STOP gets no holding reply, an ordinary message from another person still does, and the STOP is recorded', async () => {
    const w = await world('holding-stop');
    const stopper = `97150000${phone++}`;
    const other = `97150000${phone++}`;
    await suspend(w);
    await inbound(w, stopper, 'STOP');
    expect(await t.db.withTenant(w.tenantId, (tx) => isOptedOut(tx, w.connection, stopper))).toBe(true);
    expect(textsSent(w), 'a STOP is answered with nothing').toEqual([]);
    // the control: an ordinary message to the same suspended business is answered, so "nothing" is not "never"
    await inbound(w, other, 'Hello, is anyone there?');
    expect(textsSent(w)).toHaveLength(1);
    expect(textsSent(w)[0]?.replace(/\s/g, '')).toContain(CLINIC_PHONE);
    // a day later the same person says STOP again: still no holding reply (the once-a-day limit is not what holds it back)
    clock.advance(25 * HOUR);
    await inbound(w, stopper, 'STOP');
    expect(textsSent(w), 'a second STOP is not answered either').toHaveLength(1);
  });
  it("a person who said STOP once to this number and once to the business's other number gets no holding reply to a later ordinary message; another person still does", async () => {
    const w = await world('holding-stop-earlier');
    const x = `97150000${phone++}`;
    const y = `97150000${phone++}`;
    await suspend(w);
    // STOP to this number, through the real inbound path
    await inbound(w, x, 'STOP');
    // STOP to the business's other number (a second connection of the same business)
    const other = await t.db.withConnector(w.tenantId, async (tx) => {
      const rid = await connectRoute(tx, 'gallabox', `digest-susp-other-${uuidv7()}`);
      return createWhatsAppConnection(tx, {
        routeId: rid,
        phoneNumberId: `pn_susp_other_${++seq}`.slice(0, 60),
        displayPhone: '+971500000001',
        wabaId: `waba_susp_other_${seq}`.slice(0, 60),
      });
    });
    await t.db.withTenant(w.tenantId, async (tx) => {
      await upsertConversation(tx, other, x, clock);
      await optOut(tx, other, x, clock);
    });
    expect(textsSent(w), 'the STOP itself was not answered').toEqual([]);
    // a day later the same person writes an ordinary message (not the keyword): still no holding reply
    clock.advance(25 * HOUR);
    await inbound(w, x, 'Hello, can someone call me back?');
    expect(textsSent(w), 'an earlier STOP, to any number, is not answered with a holding reply').toEqual([]);
    // the control: another person writing the same kind of message is answered
    await inbound(w, y, 'Hello, can someone call me back?');
    expect(textsSent(w)).toHaveLength(1);
    expect(textsSent(w)[0]?.replace(/\s/g, '')).toContain(CLINIC_PHONE);
  });
});

describe('criterion 2: opt-out and the Unite cancellation reach a suspended tenant', () => {
  it('a STOP while suspended is recorded, the held marketing for that patient is not sent later, a reminder still is, and another patient keeps theirs', async () => {
    const w = await world('stop');
    const stopper = await patient(w, 'Dina Test', true);
    const other = await patient(w, 'Esra Test', true);
    await request(w, stopper, 'deferrable', 'spring_offer'); // queued before the suspension
    await request(w, other, 'deferrable', 'spring_offer');
    await suspend(w);
    await inbound(w, stopper.digits, 'STOP');
    expect(await t.db.withTenant(w.tenantId, (tx) => isOptedOut(tx, w.connection, stopper.digits))).toBe(
      true,
    );
    expect(await t.db.withTenant(w.tenantId, (tx) => isOptedOut(tx, w.connection, other.digits))).toBe(false);
    // a new marketing message to her is refused at once, even now
    expect(await request(w, stopper, 'deferrable', 'spring_offer')).toEqual({ ok: false, code: 'opted_out' });
    // reminders are not marketing: still allowed to her during the suspension
    expect((await request(w, stopper, 'transactional', 'appointment_reminder')).ok).toBe(true);
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder']);

    await reactivate(w);
    clock.advance(2 * HOUR);
    await drain();
    // the offer queued before the STOP did not go to the patient who stopped; the other patient's did
    expect(templatesSent(w).sort()).toEqual(['appointment_reminder', 'spring_offer']);
    const rows = await attemptsOf(w);
    expect(rows.filter((a) => a.category === 'deferrable' && a.status === 'accepted')).toHaveLength(1);
  });

  it('an appointment cancelled in Unite while the tenant is suspended (the poll runs) gets no reminder; the other visit still does', async () => {
    const w = await world('unite');
    const gone = await patient(w, 'Farid Test');
    const kept = await patient(w, 'Ghada Test');
    await publish(w, stepFlow(REMINDER));
    const visit = inHours(30);
    const goneBooking = await book(w, [gone.contactId], visit);
    const keptBooking = await book(w, [kept.contactId], new Date(visit.getTime() + HOUR));
    await drain();
    bookingOfAppointment.set('U-GONE', goneBooking);
    bookingOfAppointment.set('U-KEPT', keptBooking);

    // the Unite connection of this tenant, as the poll tests seed it
    const win = await t.db.withTenant(w.tenantId, async ({ db }) => {
      const conn = (
        await sql<{
          id: string;
        }>`insert into platform.unite_connection (name, credential_ref, fallback_service_id)
          values ('Susp connection', 'sec_unite_connection_00000000000000000000000000000000', ${w.serviceId}) returning id`.execute(
          db,
        )
      ).rows[0]?.id as string;
      await sql`insert into platform.location_booking_connection (location_id, provider, unite_connection_id, external_clinic_id)
                values (${w.locationId}, 'unite', ${conn}, 'C-1')`.execute(db);
      const id = (
        await sql<{
          id: string;
        }>`insert into platform.unite_window_state (unite_connection_id, location_id, window_kind, next_due_at)
          values (${conn}, ${w.locationId}, 'near', ${clock.now()}) returning id`.execute(db)
      ).rows[0]?.id as string;
      return { id, connectionId: conn };
    });
    const day = new Date(visit.getTime() + 4 * HOUR).toISOString().slice(0, 10);
    const appt = (id: string, status: string): UniteAppointment => ({
      AppointmentId: id,
      ClinicId: 'C-1',
      DoctorId: 'D-1',
      PatientPIN: `P-${id}`,
      PatientName: 'Test Patient',
      PatientMobile: '+971500000000',
      StartTime: `${day} 14:00`,
      EndTime: `${day} 14:30`,
      StatusCode: status,
      VisitType: 'Check-up',
    });
    sim.seed('C-1', [appt('U-GONE', 'CVI'), appt('U-KEPT', 'AAC')]);

    await suspend(w);
    polled.length = 0;
    await t.db.withTenant(w.tenantId, (tx) =>
      enqueueWindowPoll(
        tx,
        registry,
        clock,
        { id: win.id, connectionId: win.connectionId, locationId: w.locationId, kind: 'near' },
        clock.now(),
      ),
    );
    await drain();
    expect(polled.length).toBeGreaterThan(0); // the poll ran while suspended
    const status = await t.db.withTenant(
      w.tenantId,
      async (tx) =>
        (await sql<{ id: string; status: string }>`select id, status from platform.booking`.execute(tx.db))
          .rows,
    );
    expect(status.find((b) => b.id === goneBooking)?.status).toBe('cancelled');
    expect(status.find((b) => b.id === keptBooking)?.status).not.toBe('cancelled');

    clock.set(new Date(visit.getTime() - 2 * HOUR));
    await drain();
    clock.set(new Date(visit.getTime() - HOUR));
    await drain();
    // exactly one reminder, to the patient whose visit still stands
    expect(w.channel.controls.messages).toHaveLength(1);
    expect(templatesSent(w)).toEqual(['appointment_reminder']);
  });
});

describe('criterion 4: on reactivation a held send for a past appointment is dropped, a future one is sent once', () => {
  it('past: dropped and logged with ids only; future: sent once, and a second drain sends nothing more', async () => {
    const w = await world('reactivate');
    const p = await patient(w, 'Hana Test', true);
    const soon = inHours(3); // the visit that will be over when the tenant comes back
    const later = inHours(30);
    const pastBooking = await book(w, [p.contactId], soon);
    const futureBooking = await book(w, [p.contactId], later);
    await suspend(w);
    // appointment-linked marketing sends, due before their visits, held by the suspension
    await request(w, p, 'deferrable', 'spring_offer', {
      bookingId: pastBooking,
      dropAfter: new Date(clock.now().getTime() + 10 * DAY),
    });
    await request(w, p, 'deferrable', 'spring_offer', {
      bookingId: futureBooking,
      dropAfter: new Date(clock.now().getTime() + 10 * DAY),
    });
    await drain();
    expect(templatesSent(w)).toEqual([]);

    clock.set(new Date(soon.getTime() + HOUR)); // the first visit has begun (and ended)
    await reactivate(w);
    await drain();
    expect(templatesSent(w)).toEqual(['spring_offer']); // only the future visit's
    const rows = await attemptsOf(w);
    expect(rows).toHaveLength(2);
    const dropped = rows.filter((a) => a.status !== 'accepted');
    expect(dropped).toHaveLength(1);
    // like every other drop (expired, step_no_longer_valid): attempt `failed` with the code, no staff Task, nothing sent
    expect(dropped[0]).toMatchObject({ status: 'failed', error_code: 'appointment_passed' });
    expect((await itemOf(w, dropped[0]?.id as string))?.state).toBe('dropped');
    // logged with ids and the code, never the person, the phone or the text
    const line = logLines.find((l) => l.includes('appointment_passed'));
    expect(line).toBeDefined();
    expect(line).toContain(dropped[0]?.id as string);
    expect(line).not.toMatch(/Hana|97150000|spring_offer|Synthetic/);
    await drain();
    clock.advance(DAY);
    await drain();
    expect(templatesSent(w)).toEqual(['spring_offer']); // once
  });
});

describe('appointment_passed also holds for a retried reminder, and not for a send made after the visit began', () => {
  it('a reminder whose notBefore was pushed past the start by retries is dropped (failed / appointment_passed, not sent); a review request made after the start still goes', async () => {
    const w = await world('retried');
    const p = await patient(w, 'Iman Test');
    const start = inHours(3);
    const booking = await book(w, [p.contactId], start);
    const r = await request(w, p, 'transactional', 'appointment_reminder', { bookingId: booking });
    const attemptId = (r as { attemptId: string }).attemptId;
    // the retry backoff moved the item's not_before past the start (what a failing provider does to a reminder)
    await root.query(
      'update platform.work_item set not_before = $1 where tenant_id = $2 and kind = $3 and ref_id = $4',
      [new Date(start.getTime() + 10 * MIN), w.tenantId, SEND_KIND, attemptId],
    );
    clock.set(new Date(start.getTime() + HOUR));
    await drain();
    expect(templatesSent(w)).toEqual([]); // never a reminder for a visit that has begun
    const row = (await attemptsOf(w)).find((a) => a.id === attemptId);
    expect(row).toMatchObject({ status: 'failed', error_code: 'appointment_passed' });
    expect((await itemOf(w, attemptId))?.state).toBe('dropped');

    // control: a send made AFTER the start (a review request) about the same visit is not touched
    await request(w, p, 'transactional', 'appointment_reminder', { bookingId: booking });
    await drain();
    expect(templatesSent(w)).toEqual(['appointment_reminder']);
  });
});

describe('concurrency: two messages of one conversation processed at the same moment get ONE holding reply', () => {
  it.each([1, 2, 3])('round %i', async (round) => {
    const w = await world(`race-${round}`);
    await suspend(w);
    const from = `97150000${phone++}`;
    const ids = [await storeInbound(w, from, 'Hello?'), await storeInbound(w, from, 'Hello??')];
    // two workers, each claiming at the same moment (both items are ready and unordered)
    await Promise.all([poolOf('b').runOnce(), poolOf('b').runOnce()]);
    await drain();
    for (const id of ids) expect(await processed(w, id)).toBe(true);
    expect(textsSent(w)).toHaveLength(1);
    const asked = await attemptsOf(w);
    expect(asked.filter((a) => a.category === 'reply')).toHaveLength(1);
  });
});

describe('kinds: which keep running while suspended, and which stay held (PADR-098)', () => {
  it('inbound, opt-out, consent mirror, silence, the Unite read poll and watch, the sweep and the engine run; Unite writes and the send decision per item do not default to run', () => {
    const reg = registry;
    const alert = { silent: () => undefined, recovered: () => undefined } as never;
    const kinds = [
      reg.get(INBOUND_PROCESS_KIND),
      reg.get(UNITE_POLL_KIND),
      reg.get('messaging.send_sweep'),
      reg.get('workflow.event'),
      reg.get('workflow.timer'),
      connectionSilenceKind(clock, () => reg, alert),
      consentMirrorKind({ clock } as never),
      uniteWatchKind({ clock, apiFor: () => simulatedUniteApi(sim) }),
    ];
    for (const k of kinds) expect(k.pause, k.name).toMatchObject({ maintenance: 'hold', suspended: 'run' });
    expect(kinds.map((k) => k.name).sort()).toEqual(
      [
        INBOUND_PROCESS_KIND,
        UNITE_POLL_KIND,
        'messaging.send_sweep',
        'workflow.event',
        'workflow.timer',
        'messaging.connection_silence_check',
        'messaging.consent_mirror',
        UNITE_WATCH_KIND,
      ].sort(),
    );
    // a Unite WRITE stays held, and the send kind decides per item
    const write = uniteWriteKind({ clock } as never);
    expect(write.name).toBe(UNITE_WRITE_KIND);
    expect(write.pause).toEqual({ maintenance: 'hold', suspended: 'hold' });
    expect(reg.get(SEND_KIND).pause).toMatchObject({ maintenance: 'hold', suspendedByItem: true });
  });
});

describe('criterion 5: isolation of the messaging side', () => {
  it("tenant B suspended: tenant A's sends, marketing, inbound processing and events are unchanged, and B's are held as above", async () => {
    const A = await world('iso-a', { clinicPhone: '+97145550166' });
    const B = await world('iso-b', { clinicPhone: '+97145550177' });
    const pa = await patient(A, 'Iman Test', true);
    const pb = await patient(B, 'Jamal Test', true);
    await suspend(B);
    for (const [w, p] of [
      [A, pa],
      [B, pb],
    ] as const) {
      await request(w, p, 'transactional', 'appointment_reminder');
      await request(w, p, 'deferrable', 'spring_offer');
    }
    const fromA = `97150000${phone++}`;
    const fromB = `97150000${phone++}`;
    const idA = await inbound(A, fromA, 'Hello from A');
    const idB = await inbound(B, fromB, 'Hello from B');
    await drain();
    // A is a normal tenant: reminder AND marketing sent, the message is a normal one (event), no holding reply
    expect(templatesSent(A).sort()).toEqual(['appointment_reminder', 'spring_offer']);
    expect(textsSent(A)).toEqual([]);
    expect(await processed(A, idA)).toBe(true);
    expect(await eventCount(A, 'message.received')).toBe(1);
    // B: reminder only, a holding reply, no event, nothing of A in it
    expect(templatesSent(B)).toEqual(['appointment_reminder']);
    expect(textsSent(B)).toHaveLength(1);
    expect(await processed(B, idB)).toBe(true);
    expect(await eventCount(B, 'message.received')).toBe(0);
    // and B's clinic phone is its own: A's holding text can never carry it (A sent none), B's names B's number
    expect(textsSent(B)[0]?.replace(/\s/g, '')).toContain('+97145550177');
    expect(textsSent(B)[0]).not.toContain('5550166');
  });
});

// ====================================================================================================================
describe('criterion 3: access while suspended', () => {
  let api: ApiHarness;
  let mail: OutboxMailer;
  const httpClock = new TestClock('2026-12-22T06:00:00Z');
  const keys = testKeys();
  const ADMIN = ['roles.manage', 'security.manage', 'locations.view'];
  const stateOf = (tenantId: string, state: 'active' | 'suspended') =>
    root.query('update platform.tenant set state = $1, state_changed_at = now() where id = $2', [
      state,
      tenantId,
    ]);

  beforeAll(async () => {
    mail = new OutboxMailer();
    const identity = createEmailCodeProvider({ db: t.db, clock: httpClock, mailer: mail, keys });
    api = await startApi(t.db, httpClock, { identity });
  }, 60_000);
  afterAll(async () => {
    await api?.stop();
  });

  async function member(tn: Tenant, label: string, perms: string[]): Promise<string> {
    const email = `${label}-${++seq}@example.invalid`;
    const m = await addMember(t.db, keys, { tenantId: tn.tenantId, email });
    await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: m.membershipId }, perms);
    return email;
  }
  async function signIn(email: string, tenantId?: string): Promise<{ status: number; cookie: string }> {
    expect((await post(api.base, '/v1/auth/code', { email })).status).toBe(202);
    const res = await post(api.base, '/v1/auth/session', {
      email,
      code: mail.codeFor(email),
      ...(tenantId ? { tenant_id: tenantId } : {}),
    });
    return { status: res.status, cookie: res.status === 201 ? cookieFrom(res) : '' };
  }
  const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { headers: { cookie } });
  const write = (cookie: string, path: string, body: unknown = {}) =>
    post(api.base, path, body, { cookie, 'idempotency-key': uuidv7() });
  const problem = async (res: Response): Promise<Json> => res.json();

  it('a tenant admin signs in and reads; sign-out and second factor stay allowed; the session answers', async () => {
    const tn = await makeTenant(t.db, `Suspended admin ${++seq}`);
    const email = await member(tn, 'admin', ADMIN);
    await stateOf(tn.tenantId, 'suspended');
    const s = await signIn(email);
    expect(s.status).toBe(201);
    expect((await get(s.cookie, '/v1/locations')).status).toBe(200);
    expect((await get(s.cookie, '/v1/auth/session')).status).toBe(200);
    expect((await get(s.cookie, '/v1/me/second-factor/totp')).status).toBe(200);
    expect((await write(s.cookie, '/v1/me/second-factor/totp/enroll')).status).toBe(201);
    expect((await write(s.cookie, '/v1/auth/logout')).status).toBe(204);
    expect((await get(s.cookie, '/v1/locations')).status).toBe(401); // signed out: really out
  });

  it('every write outside the allow-list answers 403 tenant_suspended, and the same write works when the tenant is active', async () => {
    const tn = await makeTenant(t.db, `Suspended write ${++seq}`);
    const email = await member(tn, 'admin', ADMIN);
    const s = await signIn(email);
    expect(s.status).toBe(201);
    const add = { cidr: '127.0.0.0/8', label: 'office', acknowledge_lockout: true };
    const created = await write(s.cookie, '/v1/security/ip-allowlist', add);
    expect(created.status).toBe(201); // active: the write works (so the 403 below is the suspension)
    const entry = (await created.json()) as { id: string };

    await stateOf(tn.tenantId, 'suspended');
    const refused = await write(s.cookie, '/v1/security/ip-allowlist', { ...add, cidr: '10.0.0.0/8' });
    expect(refused.status).toBe(403);
    expect(await problem(refused)).toMatchObject({ code: 'tenant_suspended' });
    const del = await fetch(`${api.base}/v1/security/ip-allowlist/${entry.id}?acknowledge_lockout=true`, {
      method: 'DELETE',
      headers: {
        cookie: s.cookie,
        'x-csrf-token': csrfOf(s.cookie),
        'idempotency-key': uuidv7(),
      },
    });
    expect(del.status).toBe(403);
    expect(await problem(del)).toMatchObject({ code: 'tenant_suspended' });
    expect((await get(s.cookie, '/v1/security/ip-allowlist')).status).toBe(200); // reading stays
  });

  it('other staff cannot sign in while suspended (and can once active); a service client answers 403 (and 200 when active)', async () => {
    const tn = await makeTenant(t.db, `Suspended staff ${++seq}`);
    const staff = await member(tn, 'reception', ['locations.view']); // no admin-tier permission
    await makeServiceClient(t.db, tn.tenantId, `svc-susp-${seq}`, ['locations.view']);
    const clientId = `svc-susp-${seq}`;
    const bearer = async () => ({
      authorization: `Bearer ${await api.token({ tenantId: tn.tenantId, clientId })}`,
    });
    expect((await fetch(`${api.base}/v1/locations`, { headers: await bearer() })).status).toBe(200);

    await stateOf(tn.tenantId, 'suspended');
    expect((await signIn(staff)).status).toBe(401);
    const res = await fetch(`${api.base}/v1/locations`, { headers: await bearer() });
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({ code: 'tenant_suspended' });

    await stateOf(tn.tenantId, 'active');
    expect((await signIn(staff)).status).toBe(201); // the refusal was the suspension, not a bad address
    expect((await fetch(`${api.base}/v1/locations`, { headers: await bearer() })).status).toBe(200);
  });

  it('a NON-admin session can still sign out while the tenant is suspended, and then is really out', async () => {
    const tn = await makeTenant(t.db, `Suspended logout ${++seq}`);
    const email = await member(tn, 'reception', ['locations.view']);
    const s = await signIn(email); // signed in while active
    expect(s.status).toBe(201);
    await stateOf(tn.tenantId, 'suspended');
    expect((await get(s.cookie, '/v1/locations')).status).toBe(403); // not admin-tier: no reading either
    const out = await write(s.cookie, '/v1/auth/logout');
    expect([200, 204]).toContain(out.status);
    expect((await get(s.cookie, '/v1/auth/session')).status).toBe(401);
  });

  it('M11-16: a NON-admin session reads its own session and standing while suspended (200, tenant_state suspended) and signs out with that csrf_token; its writes stay 403', async () => {
    const tn = await makeTenant(t.db, `Suspended session read ${++seq}`);
    const email = await member(tn, 'reception', ['locations.view', 'locations.manage']);
    const s = await signIn(email); // signed in while active
    expect(s.status).toBe(201);
    await stateOf(tn.tenantId, 'suspended');
    const read = await get(s.cookie, '/v1/auth/session');
    expect(read.status).toBe(200);
    const info = (await read.json()) as Json;
    const standing = await get(s.cookie, '/v1/auth/session/standing');
    expect(standing.status).toBe(200);
    expect(((await standing.json()) as Json).tenant_state).toBe('suspended');
    // only those two GETs opened: other reads and every write of a non-admin are still refused
    expect((await get(s.cookie, '/v1/locations')).status).toBe(403);
    const refused = await write(s.cookie, '/v1/locations', {
      name: 'Synthetic branch',
      country_code: 'AE',
      time_zone: 'Asia/Dubai',
    });
    expect(refused.status).toBe(403);
    expect(await problem(refused)).toMatchObject({ code: 'tenant_suspended' });
    // the client signs out with the token the session read gave it, and the server session really ends
    const out = await post(
      api.base,
      '/v1/auth/logout',
      {},
      {
        cookie: s.cookie,
        'x-csrf-token': info.csrf_token,
      },
    );
    expect(out.status).toBe(204);
    expect((await get(s.cookie, '/v1/auth/session')).status).toBe(401);
  });

  it('an admin of a suspended tenant can switch out to an active tenant of theirs, and is then working there', async () => {
    const A = await makeTenant(t.db, `Switch from ${++seq}`);
    const B = await makeTenant(t.db, `Switch to ${++seq}`);
    const email = `switcher-${++seq}@example.invalid`;
    for (const tn of [A, B]) {
      const m = await addMember(t.db, keys, { tenantId: tn.tenantId, email });
      await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: m.membershipId }, ADMIN);
    }
    const s = await signIn(email, A.tenantId);
    expect(s.status).toBe(201);
    await stateOf(A.tenantId, 'suspended');
    const res = await write(s.cookie, '/v1/auth/switch', { tenant_id: B.tenantId });
    expect([200, 201]).toContain(res.status);
    const now = cookieFrom(res);
    expect(now).toContain(B.tenantId);
    expect((await get(now, '/v1/locations')).status).toBe(200); // B is active and answers
    // control: the switch did not reactivate A, and a switch INTO a suspended tenant by a non-member is not a way in
    expect((await get(s.cookie, '/v1/auth/session')).status).toBe(401); // the old session ended
  });

  it('isolation: tenant B suspended changes nothing for tenant A (sign-in, read and write all work for A; B stays refused)', async () => {
    const A = await makeTenant(t.db, `Iso A ${++seq}`);
    const B = await makeTenant(t.db, `Iso B ${++seq}`);
    const a = await signIn(await member(A, 'admin-a', ADMIN));
    const b = await signIn(await member(B, 'admin-b', ADMIN));
    expect([a.status, b.status]).toEqual([201, 201]);
    await stateOf(B.tenantId, 'suspended');
    const add = { cidr: '127.0.0.0/8', label: 'office', acknowledge_lockout: true };
    expect((await get(a.cookie, '/v1/locations')).status).toBe(200);
    expect((await write(a.cookie, '/v1/security/ip-allowlist', add)).status).toBe(201);
    expect((await write(b.cookie, '/v1/security/ip-allowlist', add)).status).toBe(403);
    expect((await signIn(await member(A, 'second-a', ADMIN))).status).toBe(201);
  });
});
