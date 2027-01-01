// M4-06 fix pass: one test per item of "M4-06 review and audit, merged fix list and decisions (2026-11-21)" in
// docs/build/TASKS-M4.md. Written from the decisions, not from the code. Real PostgreSQL 18, the TestClock, WorkerPool,
// the simulator; synthetic data only (invented names, example.com hosts, reserved range 97150000xxxx).
//
// The public interface this file states for the builder (src/platform/messaging/templates.ts unless noted):
//   ROTATE_KIND = 'messaging.connection_rotate'     pool 'a', refType 'messaging_connection', dedupe `rotate:<connectionId>`
//   rotateKind(deps) -> WorkKind                    deps.rotate({ tenantId, connectionId }) -> 'rotated' | 'unavailable',
//                                                   called OUTSIDE any transaction; 'rotated' clears needs_rotation;
//                                                   'unavailable' raises ONE `rotation_unavailable` alert and ends the item
//   scheduleRotate(tx, registry, clock, connectionId, correlationId, notBefore?)
//   ensureMessagingChecks(db, registry, clock)      every tenant: the three chains of each live connection that has none
//   assertMessagingKindsRegistered(registry)        throws, naming the kind, when one of the four kinds is missing
//   MessagingCheckEvent gains 'rotation_unavailable'
//   inbound.message_attempt.last_status_read_at     timestamptz null (migration), set when the reconcile reads an attempt
//   src/platform/messaging/connection.ts            rotateWebhookToken registers a NEW webhook when the provider does not
//                                                   know the stored id; setConnectionPaused never touches a removed one
//   src/app/template-ports.ts                       createCheckDeps(...).rotate: 'unavailable' without base URL or secrets
//
// Not covered (see the report): the real rotate port with a public base URL and a stored secret (the option name is the
// builder's), the real Gallabox adapter's HTTP, a 429 from the real wire (the simulator has the adapter's shape: health
// answers ok:false, the follow-up read throws the code), pagination of the template list, concurrent runs of one chain.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { createCheckDeps } from '../src/app/template-ports.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { deadlineTasksForStricterTemplate, type TaskCtx } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { NestedTransactionError, type TenantTx } from '../src/platform/db/index.ts';
import { GALLABOX_WEBHOOK_PATH } from '../src/platform/http/routes/gallabox-webhook.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ConnectDeps,
  ConnectionError,
  connectGallabox,
  createSimulatedChannel,
  type MessagingChannel,
  MessagingError,
  type MessagingErrorCode,
  type ProviderTemplate,
  registerMessagingKinds,
  removeConnection,
  rotateWebhookToken,
  type SimulatedChannel,
  setConnectionPaused,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, type SendPath, sendKind } from '../src/platform/messaging/send.ts';
import { setTemplatePlatformCategory } from '../src/platform/messaging/settings.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore, SecretError } from '../src/platform/secrets/index.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { WatchedSecrets } from './support/secrets.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-11-21T09:00:00Z');
const BASE = 'https://crm.example.test';
const OUR_URL = 'https://hooks.example.com/whatsapp/tok-9c41d7e2aa';
const PLANTED = 'planted-secret-5521-zebra';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Tpl = 'appointment_reminder' | 'spring_checkup_offer';
interface Booking {
  bookingId: string;
  contactId: string;
  startsAt: Date;
  locationId: string;
  senderKey: string;
  digits: string;
}

// ---- test-side ports --------------------------------------------------------------------------------------------------
const sims = new Map<string, SimulatedChannel>();
const calls: Record<string, unknown[][]> = {};
let wrapping = false;
const hooks = {
  channelError: undefined as unknown,
  taskError: undefined as unknown,
  pauseFailOnce: false,
  rotate: (async () => 'rotated') as (a: { tenantId: string; connectionId: string }) => Promise<string>,
};
const alerts: Record<string, unknown>[] = [];
const pauses: { tenantId: string; connectionId: string }[] = [];
const taskCalls: Record<string, unknown>[] = [];
const staffTasks: { attemptId: string; reason: string }[] = [];
const rotateCalls: { tenantId: string; connectionId: string; nested: boolean }[] = [];
const logLines: string[] = [];
const consentGrants = new Set<string>();
const outboxMem = new Map<string, { to: unknown; content: unknown }>();

function wrap(ch: MessagingChannel): MessagingChannel {
  return new Proxy(ch, {
    get(target, prop) {
      const v = (target as unknown as Record<string, unknown>)[prop as string];
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        calls[String(prop)] = [...(calls[String(prop)] ?? []), args];
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

let t: TestDb;
let send: SendPath;
let kinds: typeof import('../src/platform/messaging/templates.ts');
let poolA: WorkerPool;
let poolB: WorkerPool;
let deps: Record<string, unknown>;
let registry: WorkRegistry;
let api: ApiHarness;
const metrics = new MetricsRegistry();
const logger = createLogger({
  clock,
  destination: {
    write: (line: string) => {
      logLines.push(line);
      recordLog(line);
      return true;
    },
  } as never,
});

const taskCtx = (tx: TenantTx): TaskCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'system',
});

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  kinds = await import('../src/platform/messaging/templates.ts');
  registry = buildRuntime(clock).registry; // the platform kinds, including the inbox processor the webhook route needs
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  const sendDeps = {
    registry,
    clock,
    metrics,
    logger,
    channelFor: (connectionId: string): MessagingChannel => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
    consent: {
      canSend: async (_tx: TenantTx, a: { senderKey: string; category: string }) =>
        consentGrants.has(`${a.senderKey}|${a.category}`),
    },
    locations: {
      connectionForLocation: async (tx: TenantTx, locationId: string) => {
        const r = await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        );
        return r.rows[0]?.connection_id;
      },
    },
    outbox: {
      keep: async (_tx: TenantTx, attemptId: string, p: { to: unknown; content: unknown }) => {
        outboxMem.set(attemptId, p);
      },
      load: async (_tx: TenantTx, attemptId: string) => {
        const p = outboxMem.get(attemptId);
        if (!p) throw new Error('payload not found');
        return p as never;
      },
    },
    earliestSendTime: async (_cp: unknown, now: Date) => now,
    staffTask: async (_tx: TenantTx, a: { attemptId: string; reason: string }) => {
      staffTasks.push({ attemptId: a.attemptId, reason: a.reason });
    },
    alert: () => undefined,
  } as unknown as SendDeps;
  registry.register(sendKind(sendDeps));
  send = createSendPath(sendDeps);
  deps = {
    registry,
    clock,
    metrics,
    logger,
    channelFor: (connectionId: string): MessagingChannel => {
      if (hooks.channelError !== undefined) throw hooks.channelError;
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return wrapping ? wrap(s.channel) : s.channel;
    },
    tasks: {
      deadlineTasks: async (tx: TenantTx, input: Parameters<typeof deadlineTasksForStricterTemplate>[1]) => {
        taskCalls.push({
          templateId: input.templateId,
          metaCategory: input.metaCategory,
          n: input.bookings.length,
        });
        if (hooks.taskError !== undefined) throw hooks.taskError;
        return deadlineTasksForStricterTemplate(taskCtx(tx), input);
      },
    },
    affectedBookings: async (
      tx: TenantTx,
      a: { connectionId: string; templateName: string; language: string },
    ) => {
      const r = await sql<{
        booking_id: string;
        starts_at: Date;
        location_id: string;
        contact_id: string | null;
      }>`
        select distinct a.booking_id, b.starts_at, b.location_id, att.contact_id
          from inbound.message_attempt a
          join inbound.whatsapp_template tp on tp.id = a.template_id
          join platform.booking b on b.id = a.booking_id
          left join platform.booking_attendee att on att.booking_id = b.id
         where a.connection_id = ${a.connectionId} and tp.template_name = ${a.templateName}
           and tp.language = ${a.language} and a.status in ('queued', 'pending') and a.booking_id is not null`.execute(
        tx.db,
      );
      return r.rows.map((x) => ({
        bookingId: x.booking_id,
        contactId: x.contact_id,
        startsAt: x.starts_at,
        locationId: x.location_id,
      }));
    },
    // the real wiring's production shape: the callback URL cannot be rebuilt (only a digest of the token is kept)
    ownCallbackUrls: async () => [],
    ownWebhookId: async (tx: TenantTx, connectionId: string) =>
      (
        await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select('provider_webhook_id')
          .where('id', '=', connectionId)
          .executeTakeFirst()
      )?.provider_webhook_id ?? undefined,
    pauseConnection: async (a: { tenantId: string; connectionId: string }) => {
      pauses.push(a);
      if (hooks.pauseFailOnce) {
        hooks.pauseFailOnce = false;
        throw new Error(PLANTED);
      }
      await t.db.withConnector(a.tenantId, (tx) =>
        sql`update inbound.whatsapp_connection set status = 'disabled' where id = ${a.connectionId} and status = 'active'`.execute(
          tx.db,
        ),
      );
    },
    applyStatus: async (tx: TenantTx, ev: Parameters<SendPath['applyDeliveryStatus']>[1]) =>
      send.applyDeliveryStatus(tx, ev),
    rotate: async (a: { tenantId: string; connectionId: string }) => {
      // the port opens its own transaction: inside the handler's unit of work this would be a NestedTransactionError
      let nested = false;
      try {
        await t.db.withTenant(a.tenantId, (tx) => sql`select 1`.execute(tx.db));
      } catch (e) {
        nested = e instanceof NestedTransactionError;
        if (!nested) throw e;
      }
      rotateCalls.push({ ...a, nested });
      return hooks.rotate(a);
    },
    alert: (a: Record<string, unknown>) => {
      alerts.push(a);
    },
  };
  registry.register(kinds.templateSyncKind(deps as never));
  registry.register(kinds.healthKind(deps as never));
  registry.register(kinds.reconcileKind(deps as never));
  // guarded: before the fix the missing kind must fail the tests that need it, not every test in the file
  if (typeof kinds.rotateKind === 'function') registry.register(kinds.rotateKind(deps as never));
  poolA = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-a', concurrency: 4 });
  poolB = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-b', concurrency: 4 });
  api = await startApi(t.db, clock, {
    webhooks: { appSecret: 'test-app-secret-not-real' },
    gallabox: { parkKey: 'test-app-secret-not-real' },
    registry,
  });
});
afterAll(async () => {
  recordMetrics(metrics.snapshot());
  await api?.stop();
  await t?.dispose();
});
afterEach(async () => {
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  for (const k of Object.keys(calls)) delete calls[k];
  hooks.channelError = undefined;
  hooks.taskError = undefined;
  hooks.pauseFailOnce = false;
  hooks.rotate = async () => 'rotated';
  wrapping = false;
  alerts.length = 0;
  pauses.length = 0;
  taskCalls.length = 0;
  staffTasks.length = 0;
  rotateCalls.length = 0;
  consentGrants.clear();
});

// ---- fixtures ---------------------------------------------------------------------------------------------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  locA: string;
  connA: string;
  connB: string;
  simA: SimulatedChannel;
  simB: SimulatedChannel;
  tpl: Record<Tpl, string>;
}
let seq = 0;
let nextPhone = 3000;
const TPL_NAMES: Tpl[] = ['appointment_reminder', 'spring_checkup_offer'];

async function newWorld(label: string, o: { templates?: boolean } = {}): Promise<World> {
  const withTemplates = o.templates !== false;
  const tenant = await makeTenant(t.db, `${label} ${++seq}`);
  const locA = tenant.locationIds[0] as string;
  const mk = async (n: string) => {
    const connId = await t.db.withConnector(tenant.tenantId, async (tx) => {
      const routeId = await connectRoute(tx, 'gallabox', `digest-${label}-${seq}-${n}`);
      return createWhatsAppConnection(tx, {
        routeId,
        phoneNumberId: `pn_${seq}_${n}`,
        displayPhone: '+971500000000',
        wabaId: `waba_${seq}_${n}`,
      });
    });
    const sim = createSimulatedChannel({ clock });
    sims.set(connId, sim);
    return { connId, sim };
  };
  const a = await mk('a');
  const b = await mk('b');
  const tpl = {} as Record<Tpl, string>;
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${a.connId}, ${locA})`.execute(
      tx.db,
    );
    if (!withTemplates) return;
    for (const name of TPL_NAMES) {
      const meta = name === 'appointment_reminder' ? 'UTILITY' : 'MARKETING';
      for (const c of [a, b])
        c.sim.controls.setTemplate({
          providerTemplateId: `tp_${c.connId.slice(-8)}_${name}`,
          name,
          language: 'en',
          category: meta,
          status: 'APPROVED',
        });
      tpl[name] = await registerTemplate(
        tx,
        {
          connection_id: a.connId,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: name === 'appointment_reminder' ? 'transactional' : 'marketing',
        },
        clock,
      );
    }
  });
  return {
    tenant,
    tenantId: tenant.tenantId,
    locA,
    connA: a.connId,
    connB: b.connId,
    simA: a.sim,
    simB: b.sim,
    tpl,
  };
}

const inTx = <R>(w: { tenantId: string }, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(w.tenantId, fn);
const q = <R = Record<string, unknown>>(w: { tenantId: string }, query: ReturnType<typeof sql>) =>
  inTx(w, async (tx) => (await query.execute(tx.db)).rows as R[]);

async function mkBooking(w: World, name: string, startsAt: Date): Promise<Booking> {
  const contact = await inTx(w, (tx) =>
    createContact(taskCtx(tx) as unknown as ContactCtx, { name, locationId: w.locA }),
  );
  const bookingId = await inTx(w, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: w.locA,
        service_id: svc.id,
        starts_at: startsAt,
        ends_at: new Date(startsAt.getTime() + 30 * MIN),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: startsAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contact.id,
        status: 'booked',
        attended_at: null,
        overbook_reason: null,
        updated_at: startsAt,
      })
      .execute();
    return b.id;
  });
  const digits = `97150000${nextPhone++}`;
  return {
    bookingId,
    contactId: contact.id,
    startsAt,
    locationId: w.locA,
    senderKey: digits,
    digits,
  };
}

async function queueSend(
  w: World,
  b: Booking,
  name: Tpl = 'appointment_reminder',
  category: 'transactional' | 'deferrable' = 'transactional',
): Promise<string> {
  consentGrants.add(`${b.senderKey}|transactional`);
  consentGrants.add(`${b.senderKey}|marketing`);
  const r = await inTx(w, (tx) =>
    send.requestSend(tx, {
      category,
      locationId: w.locA,
      bookingId: b.bookingId,
      senderKey: b.senderKey,
      to: { kind: 'phone', digits: b.digits },
      content: { kind: 'template', templateName: name, language: 'en', bodyValues: { name: 'Test Person' } },
    } as never),
  );
  if (!r.ok) throw new Error(`send refused: ${r.code}`);
  return r.attemptId;
}

const drainB = async () => {
  for (let i = 0; i < 6; i++) if ((await poolB.runOnce()).length === 0) return;
};
const drainA = async () => {
  for (let i = 0; i < 6; i++) if ((await poolA.runOnce()).length === 0) return;
};
type Which = 'sync' | 'health' | 'reconcile';
const SCHEDULE = (): Record<Which, typeof kinds.scheduleTemplateSync> => ({
  sync: kinds.scheduleTemplateSync,
  health: kinds.scheduleHealthCheck,
  reconcile: kinds.scheduleReconcile,
});
const INTERVAL = (): Record<Which, number> => ({
  sync: kinds.TEMPLATE_SYNC_INTERVAL_MS,
  health: kinds.HEALTH_INTERVAL_MS,
  reconcile: kinds.RECONCILE_INTERVAL_MS,
});
const KIND = (): Record<Which, string> => ({
  sync: kinds.TEMPLATE_SYNC_KIND,
  health: kinds.HEALTH_KIND,
  reconcile: kinds.RECONCILE_KIND,
});
async function start(
  w: { tenantId: string; connA: string },
  which: Which,
  connectionId = w.connA,
): Promise<void> {
  await inTx(w, (tx) => SCHEDULE()[which](tx, registry, clock, connectionId, uuidv7(), clock.now()));
  await drainB();
}
async function tick(which: Which, ms?: number): Promise<void> {
  clock.advance((ms ?? INTERVAL()[which]) + 1000);
  await drainB();
}
const attemptRow = (w: World, id: string) =>
  q<{ status: string; error_code: string | null }>(
    w,
    sql`select status, error_code from inbound.message_attempt where id = ${id}`,
  ).then((r) => r[0]);
const tmplRow = (w: World, id: string) =>
  q<{
    meta_category: string;
    platform_category: string;
    effective_category: string;
    meta_status: string;
    provider_template_id: string | null;
    last_synced_at: Date | null;
    awaiting_platform_category: boolean;
  }>(
    w,
    sql`select meta_category, platform_category, effective_category, meta_status, provider_template_id, last_synced_at,
               awaiting_platform_category from inbound.whatsapp_template where id = ${id}`,
  ).then((r) => r[0]);
const tasksOf = (w: { tenantId: string }, type: string) =>
  q<{ booking_id: string | null; due_at: Date | null }>(
    w,
    sql`select booking_id, due_at from task.task where type_code = ${type} order by id`,
  );
const setProvider = (sim: SimulatedChannel, name: string, over: Partial<ProviderTemplate>) =>
  sim.controls.setTemplate({
    providerTemplateId: `tp_${name}`,
    name,
    language: 'en',
    category: name === 'appointment_reminder' ? 'UTILITY' : 'MARKETING',
    status: 'APPROVED',
    ...over,
  });
const items = (w: { tenantId: string }, connectionId: string, kind: string) =>
  q<{
    state: string;
    not_before: Date;
    last_error_code: string | null;
    failures: number;
    dedupe_key: string | null;
    pool: string;
    ref_type: string | null;
  }>(
    w,
    sql`select state, not_before, last_error_code, failures, dedupe_key, pool, ref_type from platform.work_item
         where ref_id = ${connectionId} and kind = ${kind} order by created_at`,
  );
const healthRow = (w: { tenantId: string }, connectionId: string) =>
  q<{ error_streak: number; unhealthy: boolean; needs_rotation: boolean; updated_at: Date }>(
    w,
    sql`select error_streak, unhealthy, needs_rotation, updated_at from inbound.connection_health where connection_id = ${connectionId}`,
  ).then((r) => r[0]);
const connStatus = (w: { tenantId: string }, connectionId: string) =>
  q<{ status: string }>(
    w,
    sql`select status from inbound.whatsapp_connection where id = ${connectionId}`,
  ).then((r) => r[0]?.status);
const setStoredWebhookId = (w: { tenantId: string }, connectionId: string, id: string) =>
  t.db.withConnector(w.tenantId, (tx) =>
    sql`update inbound.whatsapp_connection set provider_webhook_id = ${id} where id = ${connectionId}`.execute(
      tx.db,
    ),
  );
const setConnStatus = (w: { tenantId: string }, connectionId: string, status: string) =>
  t.db.withConnector(w.tenantId, (tx) =>
    sql`update inbound.whatsapp_connection set status = ${status} where id = ${connectionId}`.execute(tx.db),
  );
const ready = <T extends { state: string }>(xs: T[]) => xs.filter((i) => i.state === 'ready');
const errorLinesFor = (connectionId: string) =>
  logLines.filter((l) => l.includes(connectionId) && /"error_code":\s*"[a-z0-9_]{1,40}"/.test(l));

// ====================================================================================================================
describe('item 1: a disabled or deleted webhook of ours is repaired by an asynchronous rotation (decision)', () => {
  it('a disabled webhook of ours (real wiring shape: no callback URL, stored id): needs_rotation, ONE alert, exactly one rotate item, no re-register', async () => {
    const w = await newWorld('Rotate Disabled');
    wrapping = true;
    const hook = await w.simA.channel.registerWebhook({ callbackUrl: OUR_URL, events: ['message_received'] });
    await setStoredWebhookId(w, w.connA, hook.providerWebhookId);
    w.simA.controls.disableWebhook(hook.providerWebhookId);

    await start(w, 'reconcile');
    expect((await healthRow(w, w.connA))?.needs_rotation).toBe(true);
    expect(alerts.filter((a) => a.event === 'webhook_needs_rotation')).toHaveLength(1);
    expect(calls.reRegisterWebhook ?? []).toHaveLength(0); // the URL cannot be rebuilt here
    const rotateItems = await items(w, w.connA, kinds.ROTATE_KIND);
    expect(rotateItems).toHaveLength(1);
    expect(rotateItems[0]).toMatchObject({
      state: 'ready',
      pool: 'a',
      ref_type: 'messaging_connection',
      dedupe_key: `rotate:${w.connA}`,
    });

    // the reconcile runs again before the rotation did: no second alert, still exactly one rotate item
    await tick('reconcile');
    await tick('reconcile');
    expect(alerts.filter((a) => a.event === 'webhook_needs_rotation')).toHaveLength(1);
    expect(await items(w, w.connA, kinds.ROTATE_KIND)).toHaveLength(1);
  });

  it('the rotate handler calls the rotate port once, outside any transaction, clears needs_rotation on "rotated" and ends', async () => {
    const w = await newWorld('Rotate Done');
    const hook = await w.simA.channel.registerWebhook({ callbackUrl: OUR_URL, events: ['message_received'] });
    await setStoredWebhookId(w, w.connA, hook.providerWebhookId);
    w.simA.controls.disableWebhook(hook.providerWebhookId);
    hooks.rotate = async () => {
      await w.simA.channel.reRegisterWebhook(hook.providerWebhookId, {
        callbackUrl: 'https://hooks.example.com/whatsapp/tok-new',
        events: ['message_received'],
      });
      return 'rotated';
    };
    await start(w, 'reconcile');
    await drainA();
    expect(rotateCalls).toEqual([{ tenantId: w.tenantId, connectionId: w.connA, nested: false }]);
    expect((await healthRow(w, w.connA))?.needs_rotation).toBe(false);
    expect(alerts.filter((a) => a.event === 'rotation_unavailable')).toEqual([]);
    const rotateItems = await items(w, w.connA, kinds.ROTATE_KIND);
    expect(rotateItems.map((i) => i.state)).toEqual(['done']);
  });

  it('"unavailable" (no base URL or secrets) raises ONE rotation_unavailable alert and the item ends; needs_rotation stays', async () => {
    const w = await newWorld('Rotate Unavailable');
    const hook = await w.simA.channel.registerWebhook({ callbackUrl: OUR_URL, events: ['message_received'] });
    await setStoredWebhookId(w, w.connA, hook.providerWebhookId);
    w.simA.controls.disableWebhook(hook.providerWebhookId);
    hooks.rotate = async () => 'unavailable';
    await start(w, 'reconcile');
    await drainA();
    await drainA();
    expect(rotateCalls).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'rotation_unavailable')).toEqual([
      expect.objectContaining({ event: 'rotation_unavailable', tenantId: w.tenantId, connectionId: w.connA }),
    ]);
    expect((await healthRow(w, w.connA))?.needs_rotation).toBe(true);
    expect(ready(await items(w, w.connA, kinds.ROTATE_KIND))).toEqual([]);
    expect((await items(w, w.connA, kinds.ROTATE_KIND)).map((i) => i.state)).toEqual(['done']);
  });

  it('a webhook DELETED at the provider (our stored id is not in the list) is a needs_rotation too; an enabled one of ours is not', async () => {
    const gone = await newWorld('Rotate Deleted');
    const hook = await gone.simA.channel.registerWebhook({
      callbackUrl: OUR_URL,
      events: ['message_received'],
    });
    await setStoredWebhookId(gone, gone.connA, hook.providerWebhookId);
    await gone.simA.channel.removeWebhook(hook.providerWebhookId); // staff deleted it in Gallabox's screen
    await gone.simA.channel.registerWebhook({
      callbackUrl: 'https://other.example.com/hooks/x',
      events: ['message_received'],
    });
    await start(gone, 'reconcile');
    expect((await healthRow(gone, gone.connA))?.needs_rotation).toBe(true);
    expect(alerts.filter((a) => a.event === 'webhook_needs_rotation')).toHaveLength(1);
    expect(await items(gone, gone.connA, kinds.ROTATE_KIND)).toHaveLength(1);

    // control: a healthy webhook of ours raises nothing (so the above is not "always needs rotation")
    alerts.length = 0;
    const fine = await newWorld('Rotate Fine');
    const ok = await fine.simA.channel.registerWebhook({
      callbackUrl: OUR_URL,
      events: ['message_received'],
    });
    await setStoredWebhookId(fine, fine.connA, ok.providerWebhookId);
    await start(fine, 'reconcile');
    expect((await healthRow(fine, fine.connA))?.needs_rotation ?? false).toBe(false);
    expect(alerts.filter((a) => a.event === 'webhook_needs_rotation')).toEqual([]);
    expect(await items(fine, fine.connA, kinds.ROTATE_KIND)).toEqual([]);
  });

  it('scheduleRotate: one waiting item per connection (dedupe), pool a, refType messaging_connection', async () => {
    const w = await newWorld('Rotate Schedule');
    for (let i = 0; i < 3; i++)
      await inTx(w, (tx) => kinds.scheduleRotate(tx, registry, clock, w.connA, uuidv7()));
    const rows = await items(w, w.connA, kinds.ROTATE_KIND);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pool: 'a',
      ref_type: 'messaging_connection',
      dedupe_key: `rotate:${w.connA}`,
    });
    expect(kinds.ROTATE_KIND).toBe('messaging.connection_rotate');
  });

  it('a removed connection ends its rotate item: the port is never called', async () => {
    const w = await newWorld('Rotate Removed');
    await inTx(w, (tx) => kinds.scheduleRotate(tx, registry, clock, w.connA, uuidv7()));
    await setConnStatus(w, w.connA, 'removed');
    await drainA();
    expect(rotateCalls).toEqual([]);
    expect((await items(w, w.connA, kinds.ROTATE_KIND)).map((i) => i.state)).toEqual(['dropped']);
  });
});

// ---- the real rotateWebhookToken through the simulator and the real HTTP server ------------------------------------
interface Rig {
  deps: ConnectDeps;
  urls: string[];
  sim: SimulatedChannel;
  secrets: WatchedSecrets;
  failReRegister: { code?: MessagingErrorCode };
}
function rig(): Rig {
  const sim = createSimulatedChannel({ clock });
  const urls: string[] = [];
  const failReRegister: Rig['failReRegister'] = {};
  const channel: MessagingChannel = {
    ...sim.channel,
    registerWebhook: async (reg) => {
      urls.push(reg.callbackUrl);
      return sim.channel.registerWebhook(reg);
    },
    reRegisterWebhook: async (id, reg) => {
      if (failReRegister.code) throw new MessagingError(failReRegister.code);
      urls.push(reg.callbackUrl);
      return sim.channel.reRegisterWebhook(id, reg);
    },
  };
  const secrets = new WatchedSecrets();
  return {
    sim,
    urls,
    secrets,
    failReRegister,
    deps: {
      db: t.db,
      secrets,
      clock,
      registry,
      callbackBase: BASE,
      channelFromCredentials: () => channel,
      openChannel: () => channel,
    },
  };
}
const tokenOf = (url: string): string => url.slice(url.lastIndexOf('/') + 1);
const connectReq = (channelId: string) => ({
  accountId: 'acct-fix',
  channelId,
  apiKey: 'gb-key-synthetic-7777',
  apiSecret: 'gb-secret-synthetic-8888',
  displayPhone: '+971 4 000 0000',
});
const post = (token: string, body: unknown) =>
  fetch(`${api.base}${GALLABOX_WEBHOOK_PATH.replace(':token', token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const hookMessage = (channelId: string, id: string) => ({
  id,
  accountId: 'acct-fix',
  channelId,
  channelType: 'whatsapp',
  whatsapp: {
    id: 'w',
    from: '919000000099',
    time: '2026-11-21T08:00:00.000Z',
    type: 'text',
    text: { body: 'hello' },
  },
});
const storedWebhookId = (tenantId: string, connectionId: string) =>
  t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select('provider_webhook_id')
          .where('id', '=', connectionId)
          .executeTakeFirstOrThrow()
      ).provider_webhook_id,
  );

describe('item 1 (real rotateWebhookToken through the simulator)', () => {
  it('a webhook deleted at the provider is replaced: a new one is registered and stored, the old token stops (401), the new one works', async () => {
    const tenant = await makeTenant(t.db, `Rotate Replace ${++seq}`);
    const r = rig();
    const view = await connectGallabox(r.deps, tenant.tenantId, connectReq('chan-replace'));
    const oldToken = tokenOf(r.urls[0] as string);
    const oldId = await storedWebhookId(tenant.tenantId, view.id);
    expect(oldId).not.toBeNull();
    expect((await post(oldToken, hookMessage('chan-replace', 'gb-rep-1'))).status).toBe(200);
    await r.sim.channel.removeWebhook(oldId as string); // deleted in Gallabox's own screen

    await rotateWebhookToken(r.deps, tenant.tenantId, view.id);

    const newId = await storedWebhookId(tenant.tenantId, view.id);
    expect(newId).not.toBeNull();
    expect(newId).not.toBe(oldId);
    const listed = await r.sim.channel.listWebhooks([]);
    expect(listed.map((h) => h.providerWebhookId)).toEqual([newId]);
    const newToken = tokenOf(r.urls[r.urls.length - 1] as string);
    expect(newToken).not.toBe(oldToken);
    expect((await post(oldToken, hookMessage('chan-replace', 'gb-rep-2'))).status).toBe(401);
    expect((await post(newToken, hookMessage('chan-replace', 'gb-rep-3'))).status).toBe(200);
  });

  it('negative: a provider that is merely unavailable is NOT a deleted webhook: no new webhook, the old token still works, provider_failed', async () => {
    const tenant = await makeTenant(t.db, `Rotate Unavail ${++seq}`);
    const r = rig();
    const view = await connectGallabox(r.deps, tenant.tenantId, connectReq('chan-unavail'));
    const oldToken = tokenOf(r.urls[0] as string);
    const oldId = await storedWebhookId(tenant.tenantId, view.id);
    r.failReRegister.code = 'unavailable';
    await expect(rotateWebhookToken(r.deps, tenant.tenantId, view.id)).rejects.toMatchObject({
      code: 'provider_failed',
    });
    expect(await storedWebhookId(tenant.tenantId, view.id)).toBe(oldId);
    expect((await r.sim.channel.listWebhooks([])).map((h) => h.providerWebhookId)).toEqual([oldId]);
    expect((await post(oldToken, hookMessage('chan-unavail', 'gb-un-1'))).status).toBe(200);
  });
});

describe('a rotation that goes on after its clinic was closed (M12-28)', () => {
  /** A connected clinic; `at` closes it and removes its webhook, as an offboarding does, at that point of the rotation. */
  async function rotateWhileClosing(at: 'before' | 'after' | 'after, provider down') {
    const { tenantId } = await makeTenant(t.db, `Rotate Closing ${++seq}`);
    const r = rig();
    const told: unknown[] = [];
    r.deps.alert = (e, tenant) => told.push({ ...e, tenant });
    const view = await connectGallabox(r.deps, tenantId, connectReq(`chan-closing-${seq}`));
    const oldId = await storedWebhookId(tenantId, view.id);
    const actor = { tenantId, operator: 'ops-test', ticket: 'OPS-1', clock };
    let closed = false;
    const closeAndRemove = async () => {
      await requestOffboarding(t.db, actor);
      await freezeTenant(t.db, actor);
      await removeConnection(r.deps, tenantId, view.id);
      closed = true; // the rotation gives every error the same code, so an error in here would pass unseen
    };
    const channel = r.deps.openChannel('', { accountId: '', channelId: '' });
    let made = 0;
    let down = false;
    const watched: MessagingChannel = {
      ...channel,
      reRegisterWebhook: async (id, reg) => {
        if (at === 'before') await closeAndRemove();
        return channel.reRegisterWebhook(id, reg);
      },
      registerWebhook: async (reg) => {
        made++;
        const w = await channel.registerWebhook(reg);
        if (at !== 'before') await closeAndRemove();
        down = at === 'after, provider down';
        return w;
      },
      removeWebhook: async (id) => {
        if (down) throw new MessagingError('unavailable');
        return channel.removeWebhook(id);
      },
    };
    if (at !== 'before') await channel.removeWebhook(oldId as string); // unknown to the provider: a new one is made
    const rotating = rotateWebhookToken({ ...r.deps, openChannel: () => watched }, tenantId, view.id);
    await expect(rotating).rejects.toMatchObject({ code: 'provider_failed' });
    expect(closed).toBe(true);
    const routes = await (await t.raw('postgres')).query(
      "select id from inbound.route where tenant_id = $1 and status = 'active'",
      [tenantId],
    );
    expect(routes.rows, 'neither the old nor the new address stays connected').toEqual([]);
    return { made, told, left: (await r.sim.channel.listWebhooks([])).length, tenantId, id: view.id };
  }

  it('makes no new webhook once the clinic is closed; one made at that moment is taken back, or said when the provider keeps it', async () => {
    expect(await rotateWhileClosing('before')).toMatchObject({ made: 0, left: 0, told: [] });
    expect(await rotateWhileClosing('after')).toMatchObject({ made: 1, left: 0, told: [] });
    const kept = await rotateWhileClosing('after, provider down');
    expect(kept).toMatchObject({ made: 1, left: 1 });
    expect(kept.told).toEqual([
      { event: 'messaging.webhook_left_behind', connectionId: kept.id, tenant: kept.tenantId },
    ]);
  });

  it('a clinic that is suspended, or put in an ordinary maintenance, at that moment keeps the new webhook', async () => {
    const pg = await t.raw('postgres');
    for (const [name, change] of [
      ['suspended', "state = 'suspended'"],
      ['maintenance', "mode = 'maintenance'"],
    ] as const) {
      const { tenantId } = await makeTenant(t.db, `Rotate ${name} ${++seq}`);
      const r = rig();
      const view = await connectGallabox(r.deps, tenantId, connectReq(`chan-${name}`));
      const channel = r.deps.openChannel('', { accountId: '', channelId: '' });
      await channel.removeWebhook((await storedWebhookId(tenantId, view.id)) as string);
      const openChannel = () => ({
        ...channel,
        reRegisterWebhook: async (...a: Parameters<MessagingChannel['reRegisterWebhook']>) => {
          await pg.query(`update platform.tenant set ${change} where id = $1`, [tenantId]);
          return channel.reRegisterWebhook(...a);
        },
      });
      await rotateWebhookToken({ ...r.deps, openChannel }, tenantId, view.id);
      const left = await r.sim.channel.listWebhooks([]);
      expect(
        left.map((h) => h.providerWebhookId),
        name,
      ).toEqual([await storedWebhookId(tenantId, view.id)]);
    }
  });
});

// ====================================================================================================================
describe('item 3: a template that becomes non-sendable raises the same tasks as a re-categorization', () => {
  for (const status of ['PAUSED', 'REJECTED', 'DISABLED'] as const)
    it(`${status}: one deadline task per affected booking, one admin alert; a queued transactional send meeting it ends failed with ONE staff task; the other template still goes out`, async () => {
      const w = await newWorld(`Status ${status}`);
      const far = await mkBooking(w, 'Quillon Far Test', new Date(clock.now().getTime() + 3 * DAY));
      const near = await mkBooking(w, 'Quillon Near Test', new Date(clock.now().getTime() + 2 * HOUR));
      const other = await mkBooking(w, 'Quillon Promo Test', new Date(clock.now().getTime() + 3 * DAY));
      const sFar = await queueSend(w, far);
      const sNear = await queueSend(w, near);
      const sOther = await queueSend(w, other, 'spring_checkup_offer', 'deferrable');
      setProvider(w.simA, 'appointment_reminder', { status });
      w.simA.controls.setTemplate({
        providerTemplateId: `tp_${w.connA.slice(-8)}_appointment_reminder`,
        name: 'appointment_reminder',
        language: 'en',
        category: 'UTILITY',
        status,
      });
      w.simA.controls.setTemplate({
        providerTemplateId: `tp_${w.connA.slice(-8)}_spring_checkup_offer`,
        name: 'spring_checkup_offer',
        language: 'en',
        category: 'MARKETING',
        status: 'APPROVED',
      });

      await start(w, 'sync');

      expect((await tmplRow(w, w.tpl.appointment_reminder))?.meta_status).toBe(status);
      const deadlines = await tasksOf(w, 'deadline');
      expect(deadlines.map((d) => d.booking_id).sort()).toEqual([far.bookingId, near.bookingId].sort());
      for (const d of deadlines) {
        const b = d.booking_id === far.bookingId ? far : near;
        expect(d.due_at?.getTime()).toBeLessThan(b.startsAt.getTime());
      }
      expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
      expect(taskCalls).toHaveLength(1);

      // a repeat of the same sync changes nothing (the same change is not a second change)
      await tick('sync');
      expect(await tasksOf(w, 'deadline')).toHaveLength(2);
      expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);

      // at run time the queued sends meet the non-sendable template: failed, one staff task each (transactional)
      await drainA();
      expect(await attemptRow(w, sFar)).toMatchObject({
        status: 'failed',
        error_code: 'template_not_sendable',
      });
      expect(await attemptRow(w, sNear)).toMatchObject({
        status: 'failed',
        error_code: 'template_not_sendable',
      });
      expect(staffTasks.filter((s) => s.attemptId === sFar)).toHaveLength(1);
      expect(staffTasks.filter((s) => s.attemptId === sNear)).toHaveLength(1);
      expect(staffTasks.filter((s) => s.attemptId === sOther)).toEqual([]);
      expect((await attemptRow(w, sOther))?.status).toBe('accepted');
      expect(w.simA.controls.messages).toHaveLength(1);
    });

  it('a negative control: a template that stays APPROVED and UTILITY makes no task and no alert, whatever the sync run says', async () => {
    const w = await newWorld('Status Control');
    const b = await mkBooking(w, 'Quillon Calm Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    await start(w, 'sync');
    await tick('sync');
    expect(await tasksOf(w, 'deadline')).toEqual([]);
    expect(await tasksOf(w, 'admin_alert')).toEqual([]);
    expect(taskCalls).toEqual([]);
    expect((await tmplRow(w, w.tpl.appointment_reminder))?.last_synced_at).not.toBeNull(); // the sync did run
  });

  it('a second genuine change creates NEW tasks for the same booking (the deadline key includes the change): paused, approved again, rejected', async () => {
    const w = await newWorld('Status Twice');
    const b = await mkBooking(w, 'Quillon Twice Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    const set = (status: ProviderTemplate['status']) =>
      w.simA.controls.setTemplate({
        providerTemplateId: `tp_${w.connA.slice(-8)}_appointment_reminder`,
        name: 'appointment_reminder',
        language: 'en',
        category: 'UTILITY',
        status,
      });
    set('PAUSED');
    await start(w, 'sync');
    expect(await tasksOf(w, 'deadline')).toHaveLength(1);
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
    set('APPROVED'); // back to sendable: nothing to do for staff
    await tick('sync');
    expect(await tasksOf(w, 'deadline')).toHaveLength(1);
    set('REJECTED'); // a second genuine change
    await tick('sync');
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(2);
    const deadlines = await tasksOf(w, 'deadline');
    expect(deadlines).toHaveLength(2);
    expect(new Set(deadlines.map((d) => d.booking_id))).toEqual(new Set([b.bookingId]));
  });

  it('the same holds for a category that goes stricter twice: two changes, two deadline tasks for the booking', async () => {
    const w = await newWorld('Category Twice');
    const b = await mkBooking(w, 'Quillon Flip Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    const cat = (category: string) =>
      w.simA.controls.setTemplate({
        providerTemplateId: `tp_${w.connA.slice(-8)}_appointment_reminder`,
        name: 'appointment_reminder',
        language: 'en',
        category: category as ProviderTemplate['category'],
        status: 'APPROVED',
      });
    cat('MARKETING');
    await start(w, 'sync');
    cat('UTILITY');
    await tick('sync');
    cat('MARKETING');
    await tick('sync');
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(2);
    expect(await tasksOf(w, 'deadline')).toHaveLength(2);
  });
});

// ====================================================================================================================
describe('item 4: health readings', () => {
  const noPause = (w: World) => {
    expect(pauses).toEqual([]);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toEqual([]);
    void w;
  };

  it('one failed reading (ok:false, the adapter shape of a 429) with a successful follow-up read does NOT pause: streak 1; a good reading resets it', async () => {
    const w = await newWorld('Health One');
    w.simA.controls.setHealth({ ok: false });
    await start(w, 'health');
    noPause(w);
    expect(await healthRow(w, w.connA)).toMatchObject({ error_streak: 1, unhealthy: false });
    expect(await connStatus(w, w.connA)).toBe('active');
    w.simA.controls.setHealth({ ok: true });
    await tick('health');
    expect(await healthRow(w, w.connA)).toMatchObject({ error_streak: 0, unhealthy: false });
  });

  it('three such readings in a row do pause: on the third, once; two are not enough', async () => {
    const w = await newWorld('Health Three');
    w.simA.controls.setHealth({ ok: false });
    await start(w, 'health');
    await tick('health');
    noPause(w);
    expect((await healthRow(w, w.connA))?.error_streak).toBe(2);
    await tick('health');
    expect(pauses).toEqual([{ tenantId: w.tenantId, connectionId: w.connA }]);
    const unhealthy = alerts.filter((a) => a.event === 'connection_unhealthy');
    expect(unhealthy).toHaveLength(1);
    expect(String(unhealthy[0]?.reasonCode)).toMatch(/^[a-z_]{1,40}$/);
    await tick('health');
    expect(pauses).toHaveLength(1);
    expect(await connStatus(w, w.connA)).toBe('disabled');
  });

  it('a channel with zero templates of its own does not pause on its first failed reading', async () => {
    const w = await newWorld('Health Empty', { templates: false });
    expect(await w.simA.channel.listTemplates()).toEqual([]);
    w.simA.controls.setHealth({ ok: false });
    await start(w, 'health');
    noPause(w);
    expect(await connStatus(w, w.connA)).toBe('active');
    expect((await healthRow(w, w.connA))?.error_streak).toBe(1);
  });

  it('auth_failed from the follow-up read pauses at once, with that code', async () => {
    const w = await newWorld('Health Auth Now');
    w.simA.controls.failAll('auth_failed');
    await start(w, 'health');
    expect(pauses).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toEqual([
      expect.objectContaining({ reasonCode: 'auth_failed' }),
    ]);
  });

  it('rate_limited from the follow-up read counts toward the storm: the third in a row pauses, the second does not', async () => {
    const w = await newWorld('Health Storm Follow');
    w.simA.controls.failAll('rate_limited');
    await start(w, 'health');
    await tick('health');
    noPause(w);
    await tick('health');
    expect(pauses).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
  });

  it('a lost pause (a crash after the commit: unhealthy stored, connection still active): the next failed reading pauses again; no second alert; recovery never resumes', async () => {
    const w = await newWorld('Health Lost Pause');
    w.simA.controls.failAll('auth_failed');
    await start(w, 'health');
    expect(pauses).toHaveLength(1);
    expect(await connStatus(w, w.connA)).toBe('disabled');
    // the crash: the state says unhealthy, but the pause never reached the connection
    await setConnStatus(w, w.connA, 'active');
    expect((await healthRow(w, w.connA))?.unhealthy).toBe(true);
    await tick('health');
    expect(pauses).toHaveLength(2);
    expect(await connStatus(w, w.connA)).toBe('disabled');
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
    // already paused: further failed readings do not pause again
    await tick('health');
    await tick('health');
    expect(pauses).toHaveLength(2);
    // recovery clears the flag with one alert and does not touch the connection
    w.simA.controls.failAll(undefined);
    await tick('health');
    expect(alerts.filter((a) => a.event === 'connection_recovered')).toHaveLength(1);
    expect(await connStatus(w, w.connA)).toBe('disabled');
    expect(pauses).toHaveLength(2);
  });

  it('a pause that throws once is not lost: the next failed reading pauses again while the connection is still active', async () => {
    const w = await newWorld('Health Pause Throws');
    hooks.pauseFailOnce = true;
    w.simA.controls.failAll('auth_failed');
    await start(w, 'health');
    expect(pauses).toHaveLength(1);
    expect(await connStatus(w, w.connA)).toBe('active');
    expect(logLines.join('\n')).not.toContain(PLANTED);
    await tick('health');
    expect(pauses).toHaveLength(2);
    expect(await connStatus(w, w.connA)).toBe('disabled');
  });
});

// ====================================================================================================================
describe('item 5: no chain ends on an unexpected error; the checks are ensured; the kinds are registered', () => {
  for (const which of ['sync', 'health', 'reconcile'] as const)
    it(`${which}: a channelFor that throws a SecretError re-arms exactly one item with a fixed code in the log, and the run does not retry itself`, async () => {
      const w = await newWorld(`Catch ${which}`);
      hooks.channelError = new SecretError('refused');
      await start(w, which);
      const rows = await items(w, w.connA, KIND()[which]);
      // the run that failed is done (not retried: no "handler_error"), and exactly one item waits
      expect(rows.map((r) => r.state).sort()).toEqual(['done', 'ready']);
      expect(rows.every((r) => r.last_error_code === null || r.last_error_code === undefined)).toBe(true);
      expect(rows.every((r) => r.failures === 0)).toBe(true);
      expect(ready(rows)[0]?.not_before.getTime()).toBeGreaterThan(clock.now().getTime());
      expect(errorLinesFor(w.connA).length).toBeGreaterThan(0);
      // and when the cause is gone the chain simply goes on
      hooks.channelError = undefined;
      await tick(which, 24 * HOUR);
      expect(ready(await items(w, w.connA, KIND()[which]))).toHaveLength(1);
      expect(
        (await items(w, w.connA, KIND()[which])).filter((r) => r.state === 'done').length,
      ).toBeGreaterThanOrEqual(2);
    });

  it('sync: a tasks port that throws re-arms one item, logs a fixed code, leaks nothing, and the next run still makes the tasks', async () => {
    const w = await newWorld('Catch Tasks');
    const b = await mkBooking(w, 'Quillon Catch Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });
    w.simA.controls.setTemplate({
      providerTemplateId: `tp_${w.connA.slice(-8)}_appointment_reminder`,
      name: 'appointment_reminder',
      language: 'en',
      category: 'MARKETING',
      status: 'APPROVED',
    });
    hooks.taskError = new Error(PLANTED);
    await start(w, 'sync');
    const rows = await items(w, w.connA, kinds.TEMPLATE_SYNC_KIND);
    expect(rows.map((r) => r.state).sort()).toEqual(['done', 'ready']);
    expect(logLines.join('\n')).not.toContain(PLANTED);
    expect(errorLinesFor(w.connA).length).toBeGreaterThan(0);
    hooks.taskError = undefined;
    await tick('sync');
    expect(await tasksOf(w, 'deadline')).toHaveLength(1); // the change was not lost with the failed run
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
  });

  it('rotate: a port that throws re-arms exactly one item (later than now) and logs a fixed code without the message', async () => {
    const w = await newWorld('Catch Rotate');
    hooks.rotate = async () => {
      throw new Error(PLANTED);
    };
    await inTx(w, (tx) => kinds.scheduleRotate(tx, registry, clock, w.connA, uuidv7()));
    await drainA();
    const rows = await items(w, w.connA, kinds.ROTATE_KIND);
    expect(rows.map((r) => r.state).sort()).toEqual(['done', 'ready']);
    expect(ready(rows)[0]?.not_before.getTime()).toBeGreaterThan(clock.now().getTime());
    expect(logLines.join('\n')).not.toContain(PLANTED);
    expect(errorLinesFor(w.connA).length).toBeGreaterThan(0);
  });

  for (const which of ['sync', 'health', 'reconcile'] as const)
    it(`${which}: a removed connection still ends the chain (the catch does not re-arm it)`, async () => {
      const w = await newWorld(`Removed ${which}`);
      await start(w, which);
      await setConnStatus(w, w.connA, 'removed');
      await tick(which);
      expect(ready(await items(w, w.connA, KIND()[which]))).toEqual([]);
    });

  describe('ensureMessagingChecks', () => {
    const chains = async (w: World, connectionId: string) =>
      Object.fromEntries(
        await Promise.all(
          (['sync', 'health', 'reconcile'] as const).map(
            async (k) => [k, ready(await items(w, connectionId, KIND()[k])).length] as const,
          ),
        ),
      );

    it('enqueues the three chains for an existing connection that has none, and re-arms a dead chain; idempotent; never for a removed connection', async () => {
      const w = await newWorld('Ensure One');
      const live = w.connA;
      const removed = w.connB;
      await setConnStatus(w, removed, 'removed');
      expect(await chains(w, live)).toEqual({ sync: 0, health: 0, reconcile: 0 });

      await kinds.ensureMessagingChecks(t.db, registry, clock);
      expect(await chains(w, live)).toEqual({ sync: 1, health: 1, reconcile: 1 });
      expect(await chains(w, removed)).toEqual({ sync: 0, health: 0, reconcile: 0 });

      const total = async () =>
        (
          await q<{ n: string }>(
            w,
            sql`select count(*)::text as n from platform.work_item where ref_id = any(${[live, removed]}::uuid[])`,
          )
        )[0]?.n;
      const before = await total();
      await kinds.ensureMessagingChecks(t.db, registry, clock);
      expect(await total()).toBe(before); // a second run adds nothing

      // a dead chain: the health chain's item died (dead letters); the others are alive
      await q(
        w,
        sql`update platform.work_item set state = 'dead' where ref_id = ${live} and kind = ${kinds.HEALTH_KIND}`,
      );
      expect(await chains(w, live)).toEqual({ sync: 1, health: 0, reconcile: 1 });
      await kinds.ensureMessagingChecks(t.db, registry, clock);
      expect(await chains(w, live)).toEqual({ sync: 1, health: 1, reconcile: 1 });
    });

    it("tenant isolation: each tenant's connection gets its chains in its own tenant only; B sees its own and none of A's", async () => {
      const a = await newWorld('Ensure A');
      const b = await newWorld('Ensure B');
      await kinds.ensureMessagingChecks(t.db, registry, clock);
      for (const k of ['sync', 'health', 'reconcile'] as const) {
        expect(ready(await items(a, a.connA, KIND()[k]))).toHaveLength(1);
        expect(ready(await items(b, b.connA, KIND()[k]))).toHaveLength(1);
        expect(await items(b, a.connA, KIND()[k])).toEqual([]); // B cannot even see an item naming A's connection
        expect(await items(a, b.connA, KIND()[k])).toEqual([]);
      }
    });
  });

  describe('assertMessagingKindsRegistered', () => {
    const all = () => [
      kinds.templateSyncKind(deps as never),
      kinds.healthKind(deps as never),
      kinds.reconcileKind(deps as never),
      kinds.rotateKind(deps as never),
    ];
    it('passes for a registry that has the four kinds', () => {
      const r = new WorkRegistry();
      for (const k of all()) r.register(k);
      expect(() => kinds.assertMessagingKindsRegistered(r)).not.toThrow();
    });
    it('throws for a registry missing any one of them, naming it; and for an empty one', () => {
      const names = [kinds.TEMPLATE_SYNC_KIND, kinds.HEALTH_KIND, kinds.RECONCILE_KIND, kinds.ROTATE_KIND];
      for (const missing of names) {
        const r = new WorkRegistry();
        for (const k of all()) if (k.name !== missing) r.register(k);
        expect(() => kinds.assertMessagingKindsRegistered(r), missing).toThrow(missing);
      }
      expect(() => kinds.assertMessagingKindsRegistered(new WorkRegistry())).toThrow();
    });
  });

  describe('both processes register the four kinds', () => {
    const FOUR = () => [kinds.TEMPLATE_SYNC_KIND, kinds.HEALTH_KIND, kinds.RECONCILE_KIND, kinds.ROTATE_KIND];
    it("the API's registry (composeRuntime) contains the four kinds", () => {
      const runtime = composeRuntime(t.db, new TestClock('2026-11-21T09:00:00Z'));
      const names = new Set(runtime.registry.all().map((k) => k.name));
      for (const n of FOUR()) expect(names.has(n), n).toBe(true);
    });
    const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', 'app', f), 'utf8');
    it('the worker registers the ports, asserts the kinds after registering them, and runs the hourly ensure', () => {
      const w = src('worker.ts');
      expect(w).toMatch(/registerMessagingCheckPorts\(/);
      expect(w).toMatch(/assertMessagingKindsRegistered\(/);
      expect(w).toMatch(/ensureMessagingChecks\(/);
      expect(w.indexOf('assertMessagingKindsRegistered(')).toBeGreaterThan(
        w.indexOf('registerMessagingCheckPorts('),
      );
    });
    it('the API composition asserts the kinds too', () => {
      expect(src('compose.ts')).toMatch(/assertMessagingKindsRegistered\(/);
    });
  });

  describe('setConnectionPaused never turns a removed connection into disabled', () => {
    it('on a removed connection: not_found and the status stays removed; a live one still pauses and resumes', async () => {
      const tenant = await makeTenant(t.db, `Pause Guard ${++seq}`);
      const r = rig();
      const live = await connectGallabox(r.deps, tenant.tenantId, connectReq('chan-guard-live'));
      const dead = await connectGallabox(r.deps, tenant.tenantId, connectReq('chan-guard-dead'));
      await removeConnection(r.deps, tenant.tenantId, dead.id);
      await expect(setConnectionPaused(r.deps, tenant.tenantId, dead.id, true)).rejects.toMatchObject({
        code: 'not_found',
      });
      expect(await connStatus(tenant, dead.id)).toBe('removed');
      await setConnectionPaused(r.deps, tenant.tenantId, live.id, true);
      expect(await connStatus(tenant, live.id)).toBe('disabled');
      await setConnectionPaused(r.deps, tenant.tenantId, live.id, false);
      expect(await connStatus(tenant, live.id)).toBe('active');
    });

    it('the race: the connection is removed between the read and the update: not_found (a ConnectionError), status stays removed, nothing else is changed', async () => {
      const tenant = await makeTenant(t.db, `Pause Race ${++seq}`);
      const r = rig();
      const view = await connectGallabox(r.deps, tenant.tenantId, connectReq('chan-race'));
      let removedOnce = false;
      const racing = new Proxy(t.db, {
        get(target, prop) {
          const own = Reflect.get(target, prop);
          if (prop !== 'withTenant') return typeof own === 'function' ? own.bind(target) : own;
          return async (tenantId: string, fn: Parameters<typeof t.db.withTenant>[1]) => {
            const out = await target.withTenant(tenantId, fn);
            if (!removedOnce) {
              removedOnce = true; // the read is done; now the removal lands before the update
              await removeConnection(r.deps, tenantId, view.id);
            }
            return out;
          };
        },
      }) as typeof t.db;
      const err = await setConnectionPaused({ ...r.deps, db: racing }, tenant.tenantId, view.id, true).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(removedOnce).toBe(true);
      expect(err).toBeInstanceOf(ConnectionError);
      expect((err as ConnectionError).code).toBe('not_found');
      expect(await connStatus(tenant, view.id)).toBe('removed');
    });
  });
});

// ====================================================================================================================
describe('item 6: the status read-back reaches every stuck attempt', () => {
  async function seedStuck(w: World, n: number): Promise<string[]> {
    const ids: string[] = [];
    const pg = await t.raw('postgres');
    for (let i = 0; i < n; i++) {
      const attemptId = uuidv7();
      const receipt = await w.simA.channel.send({
        attemptId,
        to: { kind: 'phone', digits: `97150000${5000 + i}` },
        content: { kind: 'text', body: 'synthetic test text' },
      });
      await pg.query(
        `insert into inbound.message_attempt (tenant_id, id, connection_id, category, status, recipient_hash, provider_message_id, created_at, updated_at)
         values ($1, $2, $3, 'transactional', 'sent', $4, $5, $6, $6)`,
        [
          w.tenantId,
          attemptId,
          w.connA,
          'ab'.repeat(16),
          receipt.providerMessageId,
          new Date(clock.now().getTime() - HOUR - i * MIN),
        ],
      );
      ids.push(receipt.providerMessageId);
    }
    return ids;
  }
  const readIds = () => (calls.readStatus ?? []).map((c) => String(c[0]));

  it('with 25 stuck attempts: 20 per run, never the same 20 twice in a row, all 25 read within two runs; last_status_read_at is set', async () => {
    const w = await newWorld('Readback 25');
    wrapping = true;
    const all = await seedStuck(w, 25);
    await start(w, 'reconcile');
    const first = readIds();
    expect(first).toHaveLength(20);
    const stamped = await q<{ n: string }>(
      w,
      sql`select count(*)::text as n from inbound.message_attempt where connection_id = ${w.connA} and last_status_read_at = ${clock.now()}`,
    );
    expect(stamped[0]?.n).toBe('20');
    const unstamped = await q<{ n: string }>(
      w,
      sql`select count(*)::text as n from inbound.message_attempt where connection_id = ${w.connA} and last_status_read_at is null`,
    );
    expect(unstamped[0]?.n).toBe('5');

    delete calls.readStatus;
    await tick('reconcile');
    const second = readIds();
    expect(second).toHaveLength(20);
    expect(new Set(second)).not.toEqual(new Set(first));
    expect(new Set([...first, ...second])).toEqual(new Set(all));
    // the five never read come first (least recently read first)
    const never = all.filter((id) => !first.includes(id));
    expect(never).toHaveLength(5);
    expect(second.slice(0, 5).sort()).toEqual([...never].sort());
  });

  it('control: with 3 stuck attempts every run reads all 3 (the batch is a ceiling, not a quota)', async () => {
    const w = await newWorld('Readback 3');
    wrapping = true;
    const all = await seedStuck(w, 3);
    await start(w, 'reconcile');
    expect(new Set(readIds())).toEqual(new Set(all));
    delete calls.readStatus;
    await tick('reconcile');
    expect(new Set(readIds())).toEqual(new Set(all));
  });

  it("isolation: tenant A's reconcile reads only A's attempts and stamps none of B's; B's own reconcile reads B's", async () => {
    const a = await newWorld('Readback Iso A');
    const b = await newWorld('Readback Iso B');
    wrapping = true;
    const idsA = await seedStuck(a, 2);
    const idsB = await seedStuck(b, 2);
    await start(a, 'reconcile');
    expect(new Set(readIds())).toEqual(new Set(idsA));
    const stampedB = await q<{ n: string }>(
      b,
      sql`select count(*)::text as n from inbound.message_attempt where last_status_read_at is not null`,
    );
    expect(stampedB[0]?.n).toBe('0');
    delete calls.readStatus;
    await start(b, 'reconcile');
    expect(new Set(readIds())).toEqual(new Set(idsB));
  });
});

// ====================================================================================================================
describe('item 7: the real ports of src/app/template-ports.ts', () => {
  const makeReal = (secrets?: InMemorySecretStore) =>
    createCheckDeps({
      db: t.db,
      clock,
      registry,
      logger,
      metrics: new MetricsRegistry(),
      ...(secrets ? { secrets } : {}),
      send: () => send,
    });

  it('affectedBookings: only queued or pending sends of that template on that connection, one entry per booking, with the attendee Contact', async () => {
    const w = await newWorld('Real Affected');
    const real = makeReal();
    const queued = await mkBooking(w, 'Quillon Real One', new Date(clock.now().getTime() + 3 * DAY));
    const sent = await mkBooking(w, 'Quillon Real Two', new Date(clock.now().getTime() + 3 * DAY));
    const promo = await mkBooking(w, 'Quillon Real Three', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, queued);
    const done = await queueSend(w, sent);
    await queueSend(w, promo, 'spring_checkup_offer', 'deferrable');
    await q(w, sql`update inbound.message_attempt set status = 'accepted' where id = ${done}`);
    const got = await inTx(w, (tx) =>
      real.affectedBookings(tx, {
        connectionId: w.connA,
        templateName: 'appointment_reminder',
        language: 'en',
      }),
    );
    expect(got).toEqual([
      {
        bookingId: queued.bookingId,
        contactId: queued.contactId,
        startsAt: queued.startsAt,
        locationId: w.locA,
      },
    ]);
    // another connection of the tenant, and another template: nothing
    expect(
      await inTx(w, (tx) =>
        real.affectedBookings(tx, {
          connectionId: w.connB,
          templateName: 'appointment_reminder',
          language: 'en',
        }),
      ),
    ).toEqual([]);
  });

  it("affectedBookings isolation: tenant B's call never sees tenant A's queued send; B's own is seen", async () => {
    const a = await newWorld('Real Affected A');
    const b = await newWorld('Real Affected B');
    const real = makeReal();
    const ba = await mkBooking(a, 'Quillon Real A', new Date(clock.now().getTime() + 3 * DAY));
    const bb = await mkBooking(b, 'Quillon Real B', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(a, ba);
    await queueSend(b, bb);
    const ask = (w: World, conn: string) =>
      inTx(w, (tx) =>
        real.affectedBookings(tx, {
          connectionId: conn,
          templateName: 'appointment_reminder',
          language: 'en',
        }),
      );
    expect(await ask(b, a.connA)).toEqual([]);
    expect((await ask(b, b.connA)).map((x) => x.bookingId)).toEqual([bb.bookingId]);
    expect((await ask(a, a.connA)).map((x) => x.bookingId)).toEqual([ba.bookingId]);
  });

  it('tasks: the real port creates one deadline task per booking and one admin alert; the same change twice creates none', async () => {
    const w = await newWorld('Real Tasks');
    const real = makeReal();
    const b = await mkBooking(w, 'Quillon Real Task', new Date(clock.now().getTime() + 3 * DAY));
    const input = {
      templateId: w.tpl.appointment_reminder,
      becameStricter: true as const,
      metaCategory: 'MARKETING.1',
      bookings: [
        { bookingId: b.bookingId, contactId: b.contactId, startsAt: b.startsAt, locationId: w.locA },
      ],
    };
    await inTx(w, (tx) => real.tasks.deadlineTasks(tx, input));
    await inTx(w, (tx) => real.tasks.deadlineTasks(tx, input));
    expect((await tasksOf(w, 'deadline')).map((d) => d.booking_id)).toEqual([b.bookingId]);
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
  });

  it('ownCallbackUrls is empty and ownWebhookId is the id stored on the connection (undefined when none)', async () => {
    const w = await newWorld('Real Own');
    const real = makeReal();
    expect(await inTx(w, (tx) => real.ownCallbackUrls(tx, w.connA))).toEqual([]);
    expect(await inTx(w, async (tx) => real.ownWebhookId?.(tx, w.connA))).toBeUndefined();
    await setStoredWebhookId(w, w.connA, 'hook-synthetic-1');
    expect(await inTx(w, async (tx) => real.ownWebhookId?.(tx, w.connA))).toBe('hook-synthetic-1');
    expect(await inTx(w, async (tx) => real.ownWebhookId?.(tx, w.connB))).toBeUndefined();
  });

  it('channelFor: a Gallabox channel from the secret store; a removed connection, a missing store or a connection of another tenant is refused', async () => {
    const w = await newWorld('Real Channel');
    const other = await newWorld('Real Channel Other');
    const secrets = new InMemorySecretStore();
    const ref = await secrets.put(
      w.tenantId,
      'gallabox_keys',
      JSON.stringify({ apiKey: 'k-synthetic', apiSecret: 's-synthetic' }),
    );
    // the setup role may not write these columns after the insert; the fixture is set up as the owner
    await (await t.raw('postgres')).query(
      `update inbound.whatsapp_connection set provider = 'gallabox', secret_ref = $1,
              provider_account_id = 'acct-real', provider_channel_id = 'chan-real',
              webhook_token_digest = repeat('1', 64) where id = $2`,
      [ref, w.connA],
    );
    const real = makeReal(secrets);
    const ch = await inTx(w, async (tx) => real.channelFor(w.connA, tx));
    expect(ch.provider).toBe('gallabox');
    // no secret store: refused (never a guess)
    await expect(inTx(w, async (tx) => makeReal().channelFor(w.connA, tx))).rejects.toThrow();
    // another tenant's connection id is not found through RLS
    await expect(inTx(other, async (tx) => real.channelFor(w.connA, tx))).rejects.toThrow();
    // a removed connection
    await setConnStatus(w, w.connA, 'removed');
    await expect(inTx(w, async (tx) => real.channelFor(w.connA, tx))).rejects.toThrow();
  });

  it('pauseConnection: the real port pauses a live connection once and refuses a removed one without changing it; the tenant comes from the argument', async () => {
    const w = await newWorld('Real Pause');
    const real = makeReal();
    for (const id of [w.connA, w.connB])
      await (await t.raw('postgres')).query(
        `update inbound.whatsapp_connection set provider = 'gallabox',
                secret_ref = 'sec_gallabox_keys_00000000000000000000000000000000',
                provider_account_id = 'acct-real', provider_channel_id = 'chan-' || id::text,
                webhook_token_digest = repeat('0', 64) where id = $1`,
        [id],
      );
    await real.pauseConnection({ tenantId: w.tenantId, connectionId: w.connA });
    expect(await connStatus(w, w.connA)).toBe('disabled');
    expect(await connStatus(w, w.connB)).toBe('active');
    await setConnStatus(w, w.connB, 'removed');
    await expect(real.pauseConnection({ tenantId: w.tenantId, connectionId: w.connB })).rejects.toThrow();
    expect(await connStatus(w, w.connB)).toBe('removed');
  });

  it('rotate: without a public base URL or secrets the real port answers "unavailable" (it neither throws nor calls the provider)', async () => {
    const w = await newWorld('Real Rotate');
    const real = makeReal();
    await expect(real.rotate({ tenantId: w.tenantId, connectionId: w.connA })).resolves.toBe('unavailable');
  });
});

// ====================================================================================================================
describe('item 7: the Template.Status branch of the webhook route, over HTTP', () => {
  const statusBody = (id: string, name = 'appointment_reminder') => ({
    name,
    new_status: 'approved',
    language: 'en',
    id,
  });
  const dueSyncs = (tenant: { tenantId: string }, connectionId: string) =>
    items(tenant, connectionId, kinds.TEMPLATE_SYNC_KIND).then((rows) =>
      rows.filter((r) => r.state === 'ready' && r.not_before.getTime() <= clock.now().getTime()),
    );
  const parked = () =>
    t.db.withRouter((tx) => tx.db.selectFrom('inbound.parked_notification').selectAll().execute());

  async function connected(tenantId: string, channelId: string, ids: { a: string; b: string }) {
    const r = rig();
    for (const [name, pid] of [
      ['appointment_reminder', ids.a],
      ['spring_checkup_offer', ids.b],
    ] as const)
      r.sim.controls.setTemplate({
        providerTemplateId: pid,
        name,
        language: 'en',
        category: 'UTILITY',
        status: 'APPROVED',
      });
    const view = await connectGallabox(r.deps, tenantId, connectReq(channelId));
    sims.set(view.id, r.sim);
    return { r, view, token: tokenOf(r.urls[0] as string) };
  }

  it('a valid token and a template this connection has listed queue ONE immediate sync (and a repeat adds none); the sync then reads the list back', async () => {
    const tenant = await makeTenant(t.db, `Status Route ${++seq}`);
    const c = await connected(tenant.tenantId, 'chan-status-1', { a: 'tp-route-1a', b: 'tp-route-1b' });
    await drainB(); // the first sync (at connect) registers the provider's templates, with their ids
    const known = await q<{ provider_template_id: string }>(
      tenant,
      sql`select provider_template_id from inbound.whatsapp_template where connection_id = ${c.view.id} order by 1`,
    );
    expect(known.map((k) => k.provider_template_id)).toEqual(['tp-route-1a', 'tp-route-1b']);
    expect(await dueSyncs(tenant, c.view.id)).toEqual([]);
    clock.advance(5 * MIN);

    expect((await post(c.token, statusBody('tp-route-1a'))).status).toBe(200);
    expect(await dueSyncs(tenant, c.view.id)).toHaveLength(1);
    expect((await post(c.token, statusBody('tp-route-1a'))).status).toBe(200);
    expect(await dueSyncs(tenant, c.view.id)).toHaveLength(1); // a second event before the run adds nothing
    await drainB();
    expect(await dueSyncs(tenant, c.view.id)).toEqual([]);
    const row = await q<{ last_synced_at: Date }>(
      tenant,
      sql`select last_synced_at from inbound.whatsapp_template where connection_id = ${c.view.id} and provider_template_id = 'tp-route-1a'`,
    );
    expect(row[0]?.last_synced_at.getTime()).toBe(clock.now().getTime()); // the immediate sync really ran
  });

  it("another connection's template id, an unknown id and an unknown name with an unknown id are parked with hashes only and queue nothing; the match is by provider id", async () => {
    const tenant = await makeTenant(t.db, `Status Park ${++seq}`);
    const one = await connected(tenant.tenantId, 'chan-park-1', { a: 'tp-park-1a', b: 'tp-park-1b' });
    const two = await connected(tenant.tenantId, 'chan-park-2', { a: 'tp-park-2a', b: 'tp-park-2b' });
    await drainB();
    clock.advance(5 * MIN);
    const before = (await parked()).length;
    for (const id of ['tp-park-2a', 'tp-never-listed'])
      expect((await post(one.token, statusBody(id))).status).toBe(200);
    // right name and language, wrong id: still not accepted (the id is what is matched)
    expect((await post(one.token, statusBody('tp-park-name-only', 'spring_checkup_offer'))).status).toBe(200);
    expect(await dueSyncs(tenant, one.view.id)).toEqual([]);
    expect(await dueSyncs(tenant, two.view.id)).toEqual([]);
    const rows = await parked();
    expect(rows.length).toBe(before + 3);
    const kept = JSON.stringify(rows);
    for (const secret of ['tp-park-2a', 'tp-never-listed', 'tp-park-name-only', one.token])
      expect(kept).not.toContain(secret);
    // control: connection two's own id on connection two's token IS accepted
    expect((await post(two.token, statusBody('tp-park-2a'))).status).toBe(200);
    expect(await dueSyncs(tenant, two.view.id)).toHaveLength(1);
  });

  it("isolation: tenant B's token with tenant A's template id is parked and queues nothing in A; B's own template id queues in B", async () => {
    const ta = await makeTenant(t.db, `Status Iso A ${++seq}`);
    const tb = await makeTenant(t.db, `Status Iso B ${++seq}`);
    const a = await connected(ta.tenantId, 'chan-iso-a', { a: 'tp-iso-a1', b: 'tp-iso-a2' });
    const b = await connected(tb.tenantId, 'chan-iso-b', { a: 'tp-iso-b1', b: 'tp-iso-b2' });
    await drainB();
    clock.advance(5 * MIN);
    expect((await post(b.token, statusBody('tp-iso-a1'))).status).toBe(200);
    expect(await dueSyncs(ta, a.view.id)).toEqual([]);
    expect(await dueSyncs(tb, b.view.id)).toEqual([]);
    expect((await post(b.token, statusBody('tp-iso-b1'))).status).toBe(200);
    expect(await dueSyncs(tb, b.view.id)).toHaveLength(1);
    expect(await dueSyncs(ta, a.view.id)).toEqual([]);
  });
});

// ====================================================================================================================
describe('item 7: new and awaiting templates (M15-TPL) and cross-tenant items', () => {
  // M15-TPL (owner, 2027-01-01: "whatever templates got approved we should be able to use it"): a new template takes
  // the provider's real status and category at once, its platform category from WhatsApp's; no staff step is needed
  const idOf = async (w: World, name: string) =>
    (
      await q<{ id: string }>(
        w,
        sql`select id from inbound.whatsapp_template where connection_id = ${w.connA} and template_name = ${name}`,
      )
    )[0]?.id as string;
  const sendWith = async (w: World, name: string, grants: ('transactional' | 'marketing')[]) => {
    const b = await mkBooking(w, `Quillon ${name}`, new Date(clock.now().getTime() + 3 * DAY));
    for (const g of grants) consentGrants.add(`${b.senderKey}|${g}`);
    return inTx(w, (tx) =>
      send.requestSend(tx, {
        category: 'transactional',
        locationId: w.locA,
        bookingId: b.bookingId,
        senderKey: b.senderKey,
        to: { kind: 'phone', digits: b.digits },
        content: { kind: 'template', templateName: name, language: 'en', bodyValues: {} },
      } as never),
    );
  };

  it('a new APPROVED template is sendable at once with its platform category from WhatsApp; MARKETING still needs opt-in; PENDING, REJECTED and UNKNOWN never send', async () => {
    const w = await newWorld('Fresh');
    setProvider(w.simA, 'new_lab_results_notice', { category: 'UTILITY' });
    setProvider(w.simA, 'new_login_code', { category: 'AUTHENTICATION' });
    setProvider(w.simA, 'new_winter_offer', { category: 'MARKETING' });
    setProvider(w.simA, 'new_odd_notice', { category: 'UNKNOWN' });
    setProvider(w.simA, 'new_pending_notice', { category: 'UTILITY', status: 'PENDING' });
    setProvider(w.simA, 'new_rejected_notice', { category: 'UTILITY', status: 'REJECTED' });
    setProvider(w.simA, 'new_unknown_notice', { category: 'UTILITY', status: 'UNKNOWN' });
    await start(w, 'sync');
    const row = async (name: string) => tmplRow(w, await idOf(w, name));
    expect(await row('new_lab_results_notice')).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'APPROVED',
      meta_category: 'UTILITY',
      platform_category: 'transactional',
      effective_category: 'transactional',
      provider_template_id: 'tp_new_lab_results_notice',
    });
    expect(await row('new_login_code')).toMatchObject({
      awaiting_platform_category: false,
      platform_category: 'transactional',
      effective_category: 'transactional',
    });
    expect(await row('new_winter_offer')).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'APPROVED',
      platform_category: 'marketing',
      effective_category: 'marketing',
    });
    // an unknown category is the strictest: marketing
    expect(await row('new_odd_notice')).toMatchObject({
      meta_category: 'MARKETING',
      platform_category: 'marketing',
    });
    expect(await row('new_pending_notice')).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'PENDING',
    });
    expect(await row('new_rejected_notice')).toMatchObject({ meta_status: 'REJECTED' });
    expect(await row('new_unknown_notice')).toMatchObject({ meta_status: 'DISABLED' });

    // sendable at once, as transactional: transactional consent is enough
    expect(await sendWith(w, 'new_lab_results_notice', ['transactional'])).toMatchObject({ ok: true });
    // a marketing template is sent as marketing: without recorded marketing opt-in it is held
    expect(await sendWith(w, 'new_winter_offer', ['transactional'])).toEqual({
      ok: false,
      code: 'consent_missing',
    });
    expect(await sendWith(w, 'new_winter_offer', ['transactional', 'marketing'])).toMatchObject({ ok: true });
    for (const name of ['new_pending_notice', 'new_rejected_notice', 'new_unknown_notice'])
      expect(await sendWith(w, name, ['transactional', 'marketing']), name).toEqual({
        ok: false,
        code: 'template_not_sendable',
      });

    // Meta later makes the UTILITY one MARKETING: it is held and the stricter change is raised, as for any template
    const id = await idOf(w, 'new_lab_results_notice');
    setProvider(w.simA, 'new_lab_results_notice', { category: 'MARKETING' });
    await tick('sync');
    expect(await tmplRow(w, id)).toMatchObject({
      platform_category: 'transactional',
      effective_category: 'marketing',
    });
    expect(taskCalls.filter((c) => c.templateId === id)).toHaveLength(1);
    expect(await sendWith(w, 'new_lab_results_notice', ['transactional', 'marketing'])).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
  });

  it('a template an earlier sync left awaiting its category settles on the next sync from WhatsApp, with no alert, and sends', async () => {
    const w = await newWorld('Stuck');
    // as the sync before M15-TPL registered them: DISABLED, MARKETING, awaiting staff
    for (const name of ['old_stuck_notice', 'old_stuck_offer', 'old_stuck_pending'])
      await inTx(w, (tx) =>
        registerTemplate(
          tx,
          {
            connection_id: w.connA,
            template_name: name,
            language: 'en',
            meta_category: 'MARKETING',
            meta_status: 'DISABLED',
            platform_category: 'marketing',
            awaiting_platform_category: true,
          },
          clock,
        ),
      );
    setProvider(w.simA, 'old_stuck_notice', { category: 'UTILITY' });
    setProvider(w.simA, 'old_stuck_offer', { category: 'MARKETING' });
    setProvider(w.simA, 'old_stuck_pending', { category: 'UTILITY', status: 'PENDING' });
    const before = taskCalls.length;
    await start(w, 'sync');
    expect(await tmplRow(w, await idOf(w, 'old_stuck_notice'))).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'APPROVED',
      meta_category: 'UTILITY',
      platform_category: 'transactional',
      effective_category: 'transactional',
    });
    expect(await tmplRow(w, await idOf(w, 'old_stuck_offer'))).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'APPROVED',
      platform_category: 'marketing',
      effective_category: 'marketing',
    });
    expect(await tmplRow(w, await idOf(w, 'old_stuck_pending'))).toMatchObject({
      awaiting_platform_category: false,
      meta_status: 'PENDING',
      platform_category: 'transactional',
    });
    expect(taskCalls).toHaveLength(before); // settling was never a stricter change: no alert, no tasks
    expect(await sendWith(w, 'old_stuck_notice', ['transactional'])).toMatchObject({ ok: true });
    expect(await sendWith(w, 'old_stuck_offer', ['transactional'])).toEqual({
      ok: false,
      code: 'consent_missing',
    });
    expect(await sendWith(w, 'old_stuck_pending', ['transactional', 'marketing'])).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
  });

  it('M15-TPL-E: staff make a settled transactional template marketing: a send without opt-in is then consent_missing; a later sync keeps the choice', async () => {
    const w = await newWorld('Edit');
    setProvider(w.simA, 'edit_visit_notice', { category: 'UTILITY' });
    await start(w, 'sync');
    const id = await idOf(w, 'edit_visit_notice');
    expect(await tmplRow(w, id)).toMatchObject({
      awaiting_platform_category: false,
      effective_category: 'transactional',
    });
    expect(await sendWith(w, 'edit_visit_notice', ['transactional'])).toMatchObject({ ok: true });
    const set = await inTx(w, (tx) =>
      setTemplatePlatformCategory(tx, registry, clock, id, 'marketing', uuidv7()),
    );
    expect(set).toMatchObject({ platformCategory: 'marketing', effectiveCategory: 'marketing' });
    // from now on it is a marketing send: refused without marketing opt-in, sent with it
    expect(await sendWith(w, 'edit_visit_notice', ['transactional'])).toEqual({
      ok: false,
      code: 'consent_missing',
    });
    expect(await sendWith(w, 'edit_visit_notice', ['transactional', 'marketing'])).toMatchObject({
      ok: true,
    });
    // the next sync does not undo the staff choice
    await tick('sync');
    expect(await tmplRow(w, id)).toMatchObject({
      platform_category: 'marketing',
      effective_category: 'marketing',
    });
  });

  it('M15-TPL-E: a send queued before staff change the template to marketing is checked again when it runs: consent_missing, nothing sent', async () => {
    const w = await newWorld('Queued');
    setProvider(w.simA, 'edit_queued_notice', { category: 'UTILITY' });
    await start(w, 'sync');
    const id = await idOf(w, 'edit_queued_notice');
    const b = await mkBooking(w, 'Quillon queued', new Date(clock.now().getTime() + 3 * DAY));
    consentGrants.add(`${b.senderKey}|transactional`); // transactional opt-in only, never marketing
    const queued = await inTx(w, (tx) =>
      send.requestSend(tx, {
        category: 'transactional',
        locationId: w.locA,
        bookingId: b.bookingId,
        senderKey: b.senderKey,
        to: { kind: 'phone', digits: b.digits },
        content: { kind: 'template', templateName: 'edit_queued_notice', language: 'en', bodyValues: {} },
      } as never),
    );
    if (!queued.ok) throw new Error(`send refused: ${queued.code}`);
    expect((await attemptRow(w, queued.attemptId))?.status).toBe('queued');
    await inTx(w, (tx) => setTemplatePlatformCategory(tx, registry, clock, id, 'marketing', uuidv7()));
    await drainA();
    expect(await attemptRow(w, queued.attemptId)).toMatchObject({
      status: 'failed',
      error_code: 'consent_missing',
    });
    expect(w.simA.controls.messages).toHaveLength(0);
  });

  it('M15-TPL-E: staff set transactional on a template WhatsApp calls MARKETING: it stays effective marketing and is never sent as transactional', async () => {
    const w = await newWorld('Strict');
    setProvider(w.simA, 'edit_winter_offer', { category: 'MARKETING' });
    await start(w, 'sync');
    const id = await idOf(w, 'edit_winter_offer');
    const set = await inTx(w, (tx) =>
      setTemplatePlatformCategory(tx, registry, clock, id, 'transactional', uuidv7()),
    );
    expect(set).toMatchObject({
      platformCategory: 'transactional',
      providerCategory: 'MARKETING',
      effectiveCategory: 'marketing',
      blockedReason: 'recategorized_to_marketing',
    });
    expect(await tmplRow(w, id)).toMatchObject({
      platform_category: 'transactional',
      effective_category: 'marketing',
    });
    // held, even for a customer who opted in to both: never relabelled to get through
    expect(await sendWith(w, 'edit_winter_offer', ['transactional'])).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
    expect(await sendWith(w, 'edit_winter_offer', ['transactional', 'marketing'])).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
  });

  it("tenant B's health, reconcile, sync and rotate items naming tenant A's connection end dead connection_missing; A's health row is untouched; B's own run works", async () => {
    const a = await newWorld('Cross A');
    const b = await newWorld('Cross B');
    await start(a, 'health'); // A has a stored health row
    const snapshot = await healthRow(a, a.connA);
    expect(snapshot).toBeDefined();
    clock.advance(10 * MIN);
    for (const which of ['sync', 'health', 'reconcile'] as const) {
      await inTx(b, (tx) => SCHEDULE()[which](tx, registry, clock, a.connA, uuidv7(), clock.now()));
      await drainB();
      expect((await items(b, a.connA, KIND()[which]))[0], which).toMatchObject({
        state: 'dead',
        last_error_code: 'connection_missing',
      });
    }
    await inTx(b, (tx) => kinds.scheduleRotate(tx, registry, clock, a.connA, uuidv7()));
    await drainA();
    expect((await items(b, a.connA, kinds.ROTATE_KIND))[0]).toMatchObject({
      state: 'dead',
      last_error_code: 'connection_missing',
    });
    expect(rotateCalls).toEqual([]); // the port was never asked to rotate another tenant's connection
    expect(await healthRow(a, a.connA)).toEqual(snapshot);
    // B can see and run its own
    await start(b, 'health');
    expect(await healthRow(b, b.connA)).toMatchObject({ error_streak: 0, unhealthy: false });
  });
});
