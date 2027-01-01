// M4-06 templates, reconcile, health, deadline tasks (PADR-035, 048, 081 items 7 and 8; design decisions 5, 6, 7).
// Written from the task's criteria before the code; this header is the public API the builder meets.
//
//   src/platform/messaging/templates.ts
//     TEMPLATE_SYNC_KIND, HEALTH_KIND, RECONCILE_KIND        work kind names (strings, distinct)
//     TEMPLATE_SYNC_INTERVAL_MS, HEALTH_INTERVAL_MS, RECONCILE_INTERVAL_MS, RECONCILE_MIN_AGE_MS   numbers (ms)
//     scheduleTemplateSync | scheduleHealthCheck | scheduleReconcile (tx, registry, clock, connectionId, correlationId,
//         notBefore?)   like scheduleSilenceCheck: one item per connection (refType 'messaging_connection', refId =
//         connection id); notBefore defaults to now + the kind's interval. The Template.Status event calls
//         scheduleTemplateSync(..., notBefore = now): it MUST run at once even when the hourly item is already waiting
//         (so the event item needs its own dedupe key, or the waiting item is pulled forward) and MUST NOT leave two
//         waiting items for the connection afterwards.
//     templateSyncKind(deps) | healthKind(deps) | reconcileKind(deps) -> WorkKind (every field declared; validateKind)
//         self re-arming: after a run exactly one item for the connection waits at now + interval; a removed
//         connection ends its own chain; an item naming a connection of ANOTHER tenant ends dead
//         `connection_missing` (the connection is read through the item's tenant transaction, RLS).
//   deps (one object for all three; `registry` is the WorkRegistry, as SendDeps):
//     { registry, clock, metrics, logger,
//       channelFor(connectionId, tx) -> MessagingChannel,
//       tasks:  { deadlineTasks(tx, input) }          input is exactly StricterTemplateInput of
//                 src/modules/task/commands.ts: { templateId, becameStricter: true, metaCategory, bookings }. The sync
//                 calls it only when applyMetaCategory says becameStricter, EVEN with zero affected bookings (the admin
//                 hears once). `metaCategory` must differ for every genuine change of the same template (the real
//                 function keys the one admin alert on it), for example `MARKETING.<epoch ms>`;
//       affectedBookings(tx, { connectionId, templateName, language }) -> { bookingId, contactId, startsAt, locationId }[],
//       ownCallbackUrls(tx, connectionId) -> string[]   (the first one is the current URL),
//       pauseConnection({ tenantId, connectionId }) -> Promise<void>   called AFTER the item's transaction commits
//                 (setConnectionPaused opens its own transactions); never called with "resume": resuming is staff's,
//       applyStatus(tx, { providerMessageId, status, failureCodes, at }) -> { changed }   (the send path's
//                 applyDeliveryStatus),
//       alert({ event, tenantId, connectionId, ...ids })   sync call, after the commit, ids and fixed codes only.
//                 events: 'quality_fell' | 'tier_fell' | 'connection_unhealthy' | 'connection_recovered'
//                       | 'webhook_reregistered' }
//   sync:  lists channel.listTemplates(); per template of the registry's connection (by name + language): stores
//          provider_template_id and last_synced_at (platform clock) on every row it reads; status through
//          updateTemplateStatus (UNKNOWN -> DISABLED); category through applyMetaCategory (UNKNOWN -> MARKETING);
//          a provider template the registry does not have is registered as MARKETING, never sendable. Only the item's
//          connection is read or written.
//   health: channel.health(). ok:false -> unhealthy at once. A thrown MessagingError 'rate_limited' or 'unavailable'
//          counts a streak across consecutive runs; the third in a row -> unhealthy; any good answer resets the streak.
//          'auth_failed' thrown -> unhealthy at once. Unhealthy -> one alert + one pauseConnection call, none again
//          while it stays unhealthy; the first good answer after it -> one 'connection_recovered' and the flag clears
//          (a later failure alerts and pauses again). A falling quality (high > medium > low) or a falling
//          broadcastLimit/tier -> one 'quality_fell' / 'tier_fell'; the first reading is a baseline, never an alert.
//          The state (last reading, streak, unhealthy flag) must be kept per connection, in the database.
//   reconcile: channel.listWebhooks(ownCallbackUrls): a disabled one with ours=true is re-registered through
//          reRegisterWebhook({ callbackUrl: first own URL, events }) and alerted once; ours=false is never touched.
//          Attempts of the item's connection still `accepted`/`sent` and older than RECONCILE_MIN_AGE_MS (by
//          updated_at) are read with readStatus and applied through deps.applyStatus; a younger one is not read.
//
// Synthetic data only: invented names, reserved range 97150000xxxx, example.com hosts. Time from the TestClock.
// Not covered (see the report): staff setting the platform category afterwards (crm_app has no UPDATE grant on it),
// the tier ORDER for Gallabox's real labels, a 429 storm through the real Gallabox adapter (its health() hides the
// code), HTTP, concurrent sync runs.
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { deadlineTasksForStricterTemplate, type TaskCtx } from '../src/modules/task/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  canSendTemplate,
  connectRoute,
  createWhatsAppConnection,
  getTemplate,
  registerTemplate,
} from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  createSimulatedChannel,
  type MessagingChannel,
  MessagingError,
  type MessagingErrorCode,
  type ProviderTemplate,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, type SendPath, sendKind } from '../src/platform/messaging/send.ts';
import { validateKind, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clock = new TestClock('2026-11-21T09:00:00Z');
const OUR_URL = 'https://hooks.example.com/whatsapp/tok-7f3a91c2d4';
const OTHER_URL = 'https://other.example.com/hooks/unrelated-owner';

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

// ---- the test-side ports -------------------------------------------------------------------------------------------
const sims = new Map<string, SimulatedChannel>();
const channelCalls: string[] = [];
const calls: Record<string, unknown[][]> = {};
/** a script of answers for health(): 'ok' passes through, a code is thrown as MessagingError */
let healthScript: ('ok' | MessagingErrorCode)[] = [];
let wrapping = false;
const alerts: Record<string, unknown>[] = [];
const pauses: { tenantId: string; connectionId: string }[] = [];
const taskCalls: Record<string, unknown>[] = [];
const statusCalls: Record<string, unknown>[] = [];
const logLines: string[] = [];
const consentGrants = new Set<string>();
const outboxMem = new Map<string, { to: unknown; content: unknown }>();

function wrap(ch: MessagingChannel): MessagingChannel {
  return new Proxy(ch, {
    get(target, prop) {
      const v = (target as unknown as Record<string, unknown>)[prop as string];
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        const key = String(prop);
        calls[key] = [...(calls[key] ?? []), args];
        if (prop === 'health') {
          const next = healthScript.shift();
          if (next !== undefined && next !== 'ok') throw new MessagingError(next);
        }
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

const registry = new WorkRegistry();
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
const base = {
  registry,
  clock,
  metrics,
  logger,
  channelFor: (connectionId: string): MessagingChannel => {
    channelCalls.push(connectionId);
    const s = sims.get(connectionId);
    if (!s) throw new Error('unknown connection');
    return wrapping ? wrap(s.channel) : s.channel;
  },
};

let t: TestDb;
let send: SendPath;
let kinds: typeof import('../src/platform/messaging/templates.ts');
let poolA: WorkerPool;
let poolB: WorkerPool;
let deps: Record<string, unknown>;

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
  registry.register(feedSequencerKind(clock, () => registry));
  const sendDeps: SendDeps = {
    ...base,
    consent: {
      canSend: async (_tx, a) => consentGrants.has(`${a.senderKey}|${a.category}`),
    },
    locations: {
      connectionForLocation: async (tx, locationId) => {
        const r = await sql<{ connection_id: string }>`
          select connection_id from inbound.connection_location where location_id = ${locationId}`.execute(
          tx.db,
        );
        return r.rows[0]?.connection_id;
      },
    },
    outbox: {
      keep: async (_tx, attemptId, p) => {
        outboxMem.set(attemptId, p);
      },
      load: async (_tx, attemptId) => {
        const p = outboxMem.get(attemptId);
        if (!p) throw new Error('payload not found');
        return p as never;
      },
    },
    earliestSendTime: async (_cp, now) => now,
    staffTask: async () => undefined,
    alert: () => undefined,
  } as SendDeps;
  registry.register(sendKind(sendDeps));
  send = createSendPath(sendDeps);
  deps = {
    ...base,
    tasks: {
      deadlineTasks: async (tx: TenantTx, input: Parameters<typeof deadlineTasksForStricterTemplate>[1]) => {
        taskCalls.push({
          templateId: input.templateId,
          metaCategory: input.metaCategory,
          n: input.bookings.length,
        });
        return deadlineTasksForStricterTemplate(taskCtx(tx), input);
      },
    },
    affectedBookings: async (
      tx: TenantTx,
      a: { connectionId: string; templateName: string; language: string },
    ): Promise<{ bookingId: string; contactId: string | null; startsAt: Date; locationId: string }[]> => {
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
    ownCallbackUrls: async () => [OUR_URL],
    pauseConnection: async (a: { tenantId: string; connectionId: string }) => {
      pauses.push(a);
      await t.db.withConnector(a.tenantId, (tx) =>
        sql`update inbound.whatsapp_connection set status = 'disabled' where id = ${a.connectionId}`.execute(
          tx.db,
        ),
      );
    },
    applyStatus: async (tx: TenantTx, ev: Parameters<SendPath['applyDeliveryStatus']>[1]) => {
      statusCalls.push({ status: ev.status });
      return send.applyDeliveryStatus(tx, ev);
    },
    alert: (a: Record<string, unknown>) => {
      alerts.push(a);
    },
  };
  registry.register(kinds.templateSyncKind(deps as never));
  registry.register(kinds.healthKind(deps as never));
  registry.register(kinds.reconcileKind(deps as never));
  poolA = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-a', concurrency: 4 });
  poolB = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-b', concurrency: 4 });
});
afterAll(async () => {
  recordMetrics(metrics.snapshot());
  await t?.dispose();
});
afterEach(async () => {
  // self-re-arming items must not fire in a later test when the shared clock moves
  const pg = await t.raw('postgres');
  await pg.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  for (const k of Object.keys(calls)) delete calls[k];
  channelCalls.length = 0;
  healthScript = [];
  wrapping = false;
  alerts.length = 0;
  pauses.length = 0;
  taskCalls.length = 0;
  statusCalls.length = 0;
  consentGrants.clear();
});

// ---- fixtures ------------------------------------------------------------------------------------------------------
interface World {
  tenant: Tenant;
  tenantId: string;
  locA: string;
  connA: string;
  connB: string;
  simA: SimulatedChannel;
  simB: SimulatedChannel;
  tpl: Record<Tpl, string>;
  tplB: Record<Tpl, string>;
}
let seq = 0;
let nextPhone = 2000;
const TPL_NAMES: Tpl[] = ['appointment_reminder', 'spring_checkup_offer'];

async function newWorld(label: string): Promise<World> {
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
  const reg = async (tx: TenantTx, c: { connId: string; sim: SimulatedChannel }) => {
    const out = {} as Record<Tpl, string>;
    for (const name of TPL_NAMES) {
      const meta = name === 'appointment_reminder' ? 'UTILITY' : 'MARKETING';
      c.sim.controls.setTemplate({
        providerTemplateId: `tp_${c.connId.slice(-8)}_${name}`,
        name,
        language: 'en',
        category: meta,
        status: 'APPROVED',
      });
      out[name] = await registerTemplate(
        tx,
        {
          connection_id: c.connId,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: name === 'appointment_reminder' ? 'transactional' : 'marketing',
        },
        clock,
      );
    }
    return out;
  };
  const { tpl, tplB } = await t.db.withTenant(tenant.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${a.connId}, ${locA})`.execute(
      tx.db,
    );
    return { tpl: await reg(tx, a), tplB: await reg(tx, b) };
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
    tplB,
  };
}

const inTx = <R>(w: World, fn: (tx: TenantTx) => Promise<R>) => t.db.withTenant(w.tenantId, fn);
const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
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
    senderKey: digits, // the send path ties the sender key to the recipient's digits (M4-07)
    digits,
  };
}

/** a real queued send (status `queued`, booking_id set) that stays queued: pool a is not drained by these tests */
async function queueSend(
  w: World,
  b: Booking,
  name: Tpl = 'appointment_reminder',
  over: { dropAfter?: Date; notBefore?: Date } = {},
): Promise<string> {
  consentGrants.add(`${b.senderKey}|transactional`);
  consentGrants.add(`${b.senderKey}|marketing`);
  const r = await inTx(w, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      locationId: w.locA,
      bookingId: b.bookingId,
      senderKey: b.senderKey,
      to: { kind: 'phone', digits: b.digits },
      content: {
        kind: 'template',
        templateName: name,
        language: 'en',
        bodyValues: { name: 'Test Person', time: '10:30' },
      },
      ...over,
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
/** first run now */
async function start(w: World, which: Which, connectionId = w.connA): Promise<void> {
  await inTx(w, (tx) => SCHEDULE()[which](tx, registry, clock, connectionId, uuidv7(), clock.now()));
  await drainB();
}
/** the next scheduled run, one interval later (or `ms`) */
async function tick(which: Which, ms?: number): Promise<void> {
  clock.advance((ms ?? INTERVAL()[which]) + 1000);
  await drainB();
}
const attemptRow = (w: World, id: string) =>
  q<{ status: string; category: string; provider_message_id: string | null }>(
    w,
    sql`select status, category, provider_message_id from inbound.message_attempt where id = ${id}`,
  ).then((r) => r[0]);
const tmplRow = (w: World, id: string) =>
  q<{
    meta_category: string;
    platform_category: string;
    effective_category: string;
    meta_status: string;
    provider_template_id: string | null;
    last_synced_at: Date | null;
  }>(
    w,
    sql`select meta_category, platform_category, effective_category, meta_status, provider_template_id, last_synced_at
          from inbound.whatsapp_template where id = ${id}`,
  ).then((r) => r[0]);
const tasksOf = (w: World, type: string) =>
  q<{ booking_id: string | null; due_at: Date | null; title: string | null; execution_key: string | null }>(
    w,
    sql`select booking_id, due_at, title, execution_key from task.task where type_code = ${type} order by id`,
  );
const sendable = (w: World, id: string) =>
  inTx(w, async (tx) => {
    const r = await tx.db
      .selectFrom('inbound.whatsapp_template')
      .select(['effective_category', 'platform_category', 'meta_status'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return canSendTemplate({
      effectiveCategory: r.effective_category,
      platformCategory: r.platform_category,
      metaStatus: r.meta_status,
    }).allowed;
  });
const setProvider = (sim: SimulatedChannel, name: string, over: Partial<ProviderTemplate>) =>
  sim.controls.setTemplate({
    providerTemplateId: `tp_${name}`,
    name,
    language: 'en',
    category: name === 'appointment_reminder' ? 'UTILITY' : 'MARKETING',
    status: 'APPROVED',
    ...over,
  });
const reminderReq = (w: World, b: Booking, name: Tpl = 'appointment_reminder') =>
  inTx(w, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      locationId: w.locA,
      bookingId: b.bookingId,
      senderKey: b.senderKey,
      to: { kind: 'phone', digits: b.digits },
      content: { kind: 'template', templateName: name, language: 'en', bodyValues: { name: 'Test Person' } },
    } as never),
  );
const workItems = (w: World, connectionId: string, kind: string) =>
  q<{ state: string; not_before: Date; last_error_code: string | null }>(
    w,
    sql`select state, not_before, last_error_code from platform.work_item where ref_id = ${connectionId} and kind = ${kind} order by created_at`,
  );

// ====================================================================================================================
describe('M4-06 criterion 1: a re-categorized template blocks only its own sends, one deadline task per affected booking, one admin alert (A10)', () => {
  it('re-categorized to MARKETING: only its own template is blocked, one task per affected booking, one admin alert, nothing relabelled', async () => {
    const w = await newWorld('Templates One');
    const far = await mkBooking(w, 'Quillon Far Test', new Date(clock.now().getTime() + 3 * DAY));
    const near = await mkBooking(w, 'Quillon Near Test', new Date(clock.now().getTime() + 2 * HOUR));
    const other = await mkBooking(w, 'Quillon Promo Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, far);
    await queueSend(w, near);
    await queueSend(w, other, 'spring_checkup_offer'); // another template of the same connection: not affected
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });

    await start(w, 'sync');

    const r = await tmplRow(w, w.tpl.appointment_reminder);
    expect(r).toMatchObject({
      meta_category: 'MARKETING',
      platform_category: 'transactional',
      effective_category: 'marketing',
    });
    expect(await sendable(w, w.tpl.appointment_reminder)).toBe(false);
    expect(await sendable(w, w.tpl.spring_checkup_offer)).toBe(true);
    // one deadline task per affected booking, due before the visit; none for the unaffected template's booking
    const deadlines = await tasksOf(w, 'deadline');
    expect(deadlines.map((d) => d.booking_id).sort()).toEqual([far.bookingId, near.bookingId].sort());
    for (const d of deadlines) {
      const b = d.booking_id === far.bookingId ? far : near;
      expect(d.due_at?.getTime()).toBeLessThan(b.startsAt.getTime());
    }
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
    expect(taskCalls).toHaveLength(1);
    // the CRM never relabels: the platform category and the queued sends' categories stay as set
    expect(
      (
        await attemptRow(
          w,
          (
            await q<{ id: string }>(
              w,
              sql`select id from inbound.message_attempt where booking_id = ${far.bookingId}`,
            )
          )[0]?.id as string,
        )
      )?.category,
    ).toBe('transactional');

    // the queued sends are blocked at run time (the sync only reads the provider); the promo send of the same
    // connection still goes out, and a new send of the changed template is refused
    clock.advance(1000);
    await drainA();
    expect(w.simA.controls.messages).toHaveLength(1);
    const refused = await reminderReq(w, far);
    expect(refused).toEqual({ ok: false, code: 'template_not_sendable' });
  });

  it('idempotent: a second run, a repeated Template.Status event and an unchanged provider answer make no second task, alert or call', async () => {
    const w = await newWorld('Templates Idem');
    const b = await mkBooking(w, 'Quillon Idem Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });
    await start(w, 'sync');
    await tick('sync'); // the hourly run again
    for (let i = 0; i < 2; i++) {
      await inTx(w, (tx) => kinds.scheduleTemplateSync(tx, registry, clock, w.connA, uuidv7(), clock.now())); // the event, twice
      await drainB();
    }
    expect(taskCalls).toHaveLength(1);
    expect(await tasksOf(w, 'deadline')).toHaveLength(1);
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
  });

  it('a change with no affected booking still raises the one admin alert and no deadline task', async () => {
    const w = await newWorld('Templates NoBooking');
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });
    await start(w, 'sync');
    expect(await tasksOf(w, 'deadline')).toEqual([]);
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
  });

  it('a change that makes the category looser creates no task and no alert; flipping back to MARKETING is a new change with its own alert', async () => {
    const w = await newWorld('Templates FlipFlop');
    const b = await mkBooking(w, 'Quillon Flip Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, b);
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });
    await start(w, 'sync');
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
    setProvider(w.simA, 'appointment_reminder', { category: 'UTILITY' }); // looser
    await tick('sync');
    expect(await tmplRow(w, w.tpl.appointment_reminder)).toMatchObject({
      meta_category: 'UTILITY',
      effective_category: 'transactional',
    });
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(1);
    expect(taskCalls).toHaveLength(1);
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' }); // stricter again: a new change
    await tick('sync');
    expect(await tasksOf(w, 'admin_alert')).toHaveLength(2);
  });

  it('a Template.Status event runs the sync at once even when the hourly item is waiting, and leaves exactly one waiting item', async () => {
    const w = await newWorld('Templates Event');
    await start(w, 'sync'); // baseline run: re-arms one hour ahead
    expect(await workItems(w, w.connA, kinds.TEMPLATE_SYNC_KIND)).toHaveLength(2); // the finished one and the waiting one
    setProvider(w.simA, 'appointment_reminder', { status: 'PAUSED' });
    await inTx(w, (tx) => kinds.scheduleTemplateSync(tx, registry, clock, w.connA, uuidv7(), clock.now()));
    await drainB(); // the clock has NOT moved
    expect((await tmplRow(w, w.tpl.appointment_reminder))?.meta_status).toBe('PAUSED');
    const waiting = (await workItems(w, w.connA, kinds.TEMPLATE_SYNC_KIND)).filter(
      (i) => i.state === 'ready',
    );
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.not_before.getTime()).toBeGreaterThan(clock.now().getTime());
  });
});

describe('M4-06 criterion 2: a paused, rejected or disabled template blocks only its own sends; unknown values are the strictest; new templates take the provider’s status and category', () => {
  it('PAUSED, REJECTED and DISABLED each block only their own template; the others stay sendable', async () => {
    const w = await newWorld('Templates Status');
    const extra = await inTx(w, async (tx) => {
      const out: Record<string, string> = {};
      for (const name of ['tpl_paused', 'tpl_rejected', 'tpl_disabled']) {
        out[name] = await registerTemplate(
          tx,
          {
            connection_id: w.connA,
            meta_status: 'APPROVED',
            template_name: name,
            language: 'en',
            meta_category: 'UTILITY',
            platform_category: 'transactional',
          },
          clock,
        );
        setProvider(w.simA, name, { category: 'UTILITY' });
      }
      return out;
    });
    setProvider(w.simA, 'tpl_paused', { category: 'UTILITY', status: 'PAUSED' });
    setProvider(w.simA, 'tpl_rejected', { category: 'UTILITY', status: 'REJECTED' });
    setProvider(w.simA, 'tpl_disabled', { category: 'UTILITY', status: 'DISABLED' });
    await start(w, 'sync');
    for (const [name, status] of [
      ['tpl_paused', 'PAUSED'],
      ['tpl_rejected', 'REJECTED'],
      ['tpl_disabled', 'DISABLED'],
    ] as const) {
      expect((await tmplRow(w, extra[name] as string))?.meta_status).toBe(status);
      expect(await sendable(w, extra[name] as string), name).toBe(false);
    }
    expect(await sendable(w, w.tpl.appointment_reminder)).toBe(true);
    expect(await sendable(w, w.tpl.spring_checkup_offer)).toBe(true);
  });

  it('an UNKNOWN provider category is stored as MARKETING and an UNKNOWN status as DISABLED', async () => {
    const w = await newWorld('Templates Unknown');
    setProvider(w.simA, 'appointment_reminder', { category: 'UNKNOWN' });
    setProvider(w.simA, 'spring_checkup_offer', { status: 'UNKNOWN' });
    await start(w, 'sync');
    expect(await tmplRow(w, w.tpl.appointment_reminder)).toMatchObject({
      meta_category: 'MARKETING',
      effective_category: 'marketing',
      meta_status: 'APPROVED',
    });
    expect(await tmplRow(w, w.tpl.spring_checkup_offer)).toMatchObject({ meta_status: 'DISABLED' });
    expect(await sendable(w, w.tpl.spring_checkup_offer)).toBe(false);
  });

  // M15-TPL (owner, 2027-01-01): a new template takes WhatsApp's status and category at once, no staff step
  it('a template that exists at the provider but not in the registry takes its status and category at once; only an approved one is sent', async () => {
    const w = await newWorld('Templates New');
    setProvider(w.simA, 'new_lab_results_notice', { category: 'UTILITY' });
    setProvider(w.simA, 'new_pending_notice', { category: 'UTILITY', status: 'PENDING' });
    const b = await mkBooking(w, 'Quillon New Test', new Date(clock.now().getTime() + 3 * DAY));
    await start(w, 'sync');
    const row = await inTx(w, (tx) => getTemplate(tx, w.connA, 'new_lab_results_notice', 'en'));
    expect(row).not.toBeNull();
    expect(await tmplRow(w, row?.id as string)).toMatchObject({
      meta_category: 'UTILITY',
      meta_status: 'APPROVED',
      platform_category: 'transactional',
      effective_category: 'transactional',
    });
    expect(await sendable(w, row?.id as string)).toBe(true);
    consentGrants.add(`${b.senderKey}|transactional`);
    expect(await reminderReq(w, b, 'new_lab_results_notice' as Tpl)).toMatchObject({ ok: true });
    // a template WhatsApp has not approved is refused for every send, marketing consent or not
    const pending = await inTx(w, (tx) => getTemplate(tx, w.connA, 'new_pending_notice', 'en'));
    expect(await sendable(w, pending?.id as string)).toBe(false);
    const b2 = await mkBooking(w, 'Quillon Pending Test', new Date(clock.now().getTime() + 3 * DAY));
    consentGrants.add(`${b2.senderKey}|transactional`);
    consentGrants.add(`${b2.senderKey}|marketing`);
    expect(await reminderReq(w, b2, 'new_pending_notice' as Tpl)).toEqual({
      ok: false,
      code: 'template_not_sendable',
    });
    const deferrable = await inTx(w, (tx) =>
      send.requestSend(tx, {
        category: 'deferrable',
        locationId: w.locA,
        bookingId: b2.bookingId,
        senderKey: b2.senderKey,
        to: { kind: 'phone', digits: b2.digits },
        content: { kind: 'template', templateName: 'new_pending_notice', language: 'en', bodyValues: {} },
      } as never),
    );
    expect(deferrable).toEqual({ ok: false, code: 'template_not_sendable' });
    // and no admin alert or task: registering a template is not a change that hurts a send
    expect(await tasksOf(w, 'admin_alert')).toEqual([]);
  });

  it('provider_template_id and last_synced_at are stored on every template read, from the platform clock', async () => {
    const w = await newWorld('Templates Stored');
    const before = await tmplRow(w, w.tpl.appointment_reminder);
    expect(before?.provider_template_id).toBeNull();
    expect(before?.last_synced_at).toBeNull();
    await start(w, 'sync');
    for (const name of TPL_NAMES) {
      const r = await tmplRow(w, w.tpl[name]);
      expect(r?.provider_template_id).toBe(`tp_${w.connA.slice(-8)}_${name}`);
      expect(r?.last_synced_at?.getTime()).toBe(clock.now().getTime());
    }
  });

  it("only the item's own connection is read or written: the other connection of the tenant keeps its rows and is never listed", async () => {
    const w = await newWorld('Templates Channels');
    wrapping = true;
    setProvider(w.simA, 'appointment_reminder', { status: 'PAUSED' });
    setProvider(w.simA, 'only_on_channel_a', { category: 'UTILITY' });
    await start(w, 'sync');
    expect(channelCalls.every((c) => c === w.connA)).toBe(true);
    expect(await tmplRow(w, w.tplB.appointment_reminder)).toMatchObject({
      meta_status: 'APPROVED',
      provider_template_id: null,
      last_synced_at: null,
    });
    const onB = await q(
      w,
      sql`select 1 from inbound.whatsapp_template where connection_id = ${w.connB} and template_name = 'only_on_channel_a'`,
    );
    expect(onB).toEqual([]);
    expect((await tmplRow(w, w.tpl.appointment_reminder))?.meta_status).toBe('PAUSED');
  });
});

describe('M4-06 criterion 4: a disabled webhook is detected, re-registered and alerted once; a missed status event is repaired once', () => {
  it('a disabled webhook of ours is re-registered and alerted exactly once; one that is not ours is never touched', async () => {
    const w = await newWorld('Reconcile Hook');
    wrapping = true;
    const events = ['message_received', 'message_status', 'template_status'] as const;
    const ours = await w.simA.channel.registerWebhook({ callbackUrl: OUR_URL, events: [...events] });
    const notOurs = await w.simA.channel.registerWebhook({
      callbackUrl: OTHER_URL,
      events: ['message_received'],
    });
    w.simA.controls.disableWebhook(ours.providerWebhookId);
    w.simA.controls.disableWebhook(notOurs.providerWebhookId);
    await start(w, 'reconcile');
    const listed = await w.simA.channel.listWebhooks([OUR_URL]);
    expect(listed.find((x) => x.providerWebhookId === ours.providerWebhookId)).toMatchObject({
      ours: true,
      disabled: false,
    });
    expect(listed.find((x) => x.providerWebhookId === notOurs.providerWebhookId)).toMatchObject({
      ours: false,
      disabled: true,
    });
    expect((calls.reRegisterWebhook ?? []).map((c) => c[0])).toEqual([ours.providerWebhookId]);
    expect(alerts.filter((a) => a.event === 'webhook_reregistered')).toHaveLength(1);
    await tick('reconcile');
    await tick('reconcile');
    expect(calls.reRegisterWebhook).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'webhook_reregistered')).toHaveLength(1);
  });

  it('a missed delivery status (attempt still accepted, provider says delivered) is repaired once; a second run changes nothing; a young attempt is not read', async () => {
    const w = await newWorld('Reconcile Status');
    wrapping = true;
    const b = await mkBooking(w, 'Quillon Missed Test', new Date(clock.now().getTime() + 3 * DAY));
    const attemptId = await queueSend(w, b);
    await drainA(); // the send goes out: accepted
    expect((await attemptRow(w, attemptId))?.status).toBe('accepted');
    const msg = w.simA.controls.messages[0];
    expect(msg).toBeDefined();
    w.simA.controls.applyStatus(msg?.providerMessageId as string, 'delivered'); // the webhook event is lost
    delete calls.send;
    for (const k of ['readStatus', 'send']) delete calls[k];

    await start(w, 'reconcile'); // young: below the minimum age
    expect(calls.readStatus ?? []).toHaveLength(0);
    expect((await attemptRow(w, attemptId))?.status).toBe('accepted');

    await tick('reconcile', Math.max(kinds.RECONCILE_MIN_AGE_MS, kinds.RECONCILE_INTERVAL_MS));
    expect((await attemptRow(w, attemptId))?.status).toBe('delivered');
    expect(calls.readStatus).toHaveLength(1);
    expect(statusCalls).toHaveLength(1);

    await tick('reconcile');
    expect((await attemptRow(w, attemptId))?.status).toBe('delivered');
    expect(calls.readStatus).toHaveLength(1);
    expect(statusCalls).toHaveLength(1);
    expect(calls.send ?? []).toHaveLength(0); // the reconcile never sends
    expect(w.simA.controls.messages).toHaveLength(1);
  });

  it('control: when the provider still says accepted, the attempt stays accepted and nothing is sent', async () => {
    const w = await newWorld('Reconcile Still');
    const b = await mkBooking(w, 'Quillon Still Test', new Date(clock.now().getTime() + 3 * DAY));
    const attemptId = await queueSend(w, b);
    await drainA();
    await start(w, 'reconcile');
    await tick('reconcile', Math.max(kinds.RECONCILE_MIN_AGE_MS, kinds.RECONCILE_INTERVAL_MS));
    expect((await attemptRow(w, attemptId))?.status).toBe('accepted');
    expect(w.simA.controls.messages).toHaveLength(1);
  });
});

describe('M4-06 criterion 5: a held send after the repair goes out at most once and only if still useful', () => {
  it('the connection is paused by the health path and resumed by staff: the useful send goes out once, the expired and the consent-withdrawn ones are dropped', async () => {
    const w = await newWorld('Held Sends');
    wrapping = true;
    const keep = await mkBooking(w, 'Quillon Keep Test', new Date(clock.now().getTime() + 3 * DAY));
    const late = await mkBooking(w, 'Quillon Late Test', new Date(clock.now().getTime() + 3 * DAY));
    const optedOut = await mkBooking(w, 'Quillon Stop Test', new Date(clock.now().getTime() + 3 * DAY));
    const t0 = clock.now().getTime();
    const sKeep = await queueSend(w, keep, 'appointment_reminder', { dropAfter: new Date(t0 + 20 * HOUR) });
    const sLate = await queueSend(w, late, 'appointment_reminder', { dropAfter: new Date(t0 + 3 * HOUR) });
    const sStop = await queueSend(w, optedOut, 'appointment_reminder', {
      dropAfter: new Date(t0 + 20 * HOUR),
    });

    w.simA.controls.failAll('auth_failed'); // the provider refuses the key: fatal at once
    await start(w, 'health');
    expect(pauses).toHaveLength(1);
    clock.advance(30 * MIN);
    await drainA(); // held: the connection is paused
    expect(w.simA.controls.messages).toHaveLength(0);

    // staff repair and resume; a patient withdraws consent while the send is held
    w.simA.controls.failAll(undefined);
    await t.db.withConnector(w.tenantId, (tx) =>
      sql`update inbound.whatsapp_connection set status = 'active' where id = ${w.connA}`.execute(tx.db),
    );
    consentGrants.delete(`${optedOut.senderKey}|transactional`);
    await tick('reconcile', 4 * HOUR); // time passes: sLate's drop time is gone; the reconcile runs in between
    await start(w, 'reconcile');
    for (let i = 0; i < 3; i++) {
      clock.advance(20 * MIN);
      await drainA();
    }
    expect(w.simA.controls.messages).toHaveLength(1); // exactly once, and the right one
    expect((await attemptRow(w, sKeep))?.status).toBe('accepted');
    expect((await attemptRow(w, sLate))?.status).not.toBe('accepted');
    expect((await attemptRow(w, sStop))?.status).toBe('failed');
    const states = await q<{ state: string; ref_id: string }>(
      w,
      sql`select state, ref_id from platform.work_item where ref_id = any(${[sLate, sStop]}::uuid[])`,
    );
    expect(states).toHaveLength(2); // a loop over zero rows would pass vacuously
    expect(states.map((s) => s.ref_id).sort()).toEqual([sLate, sStop].sort());
    for (const s of states) expect(s.state).toBe('dropped');
  });
});

describe('M4-06 criterion 6: connection health', () => {
  it('a falling quality rating raises one alert and not a second one on the next run; a falling tier raises one too', async () => {
    const w = await newWorld('Health Quality');
    await start(w, 'health'); // baseline: high, TIER_1K
    expect(alerts).toEqual([]);
    w.simA.controls.setHealth({ qualityRating: 'low' });
    await tick('health');
    expect(alerts.filter((a) => a.event === 'quality_fell')).toHaveLength(1);
    await tick('health');
    expect(alerts.filter((a) => a.event === 'quality_fell')).toHaveLength(1);
    // a rise is no alert; a later fall is a new one
    w.simA.controls.setHealth({ qualityRating: 'high' });
    await tick('health');
    expect(alerts).toHaveLength(1);
    w.simA.controls.setHealth({ qualityRating: 'medium' });
    await tick('health');
    expect(alerts.filter((a) => a.event === 'quality_fell')).toHaveLength(2);
    // the tier falls from the baseline's 1000 per day
    w.simA.controls.setHealth({ tier: 'TIER_250', broadcastLimit: 250 });
    await tick('health');
    await tick('health');
    expect(alerts.filter((a) => a.event === 'tier_fell')).toHaveLength(1);
    expect(pauses).toEqual([]); // a falling rating alerts; it does not pause
  });

  it('an auth failure (key refused) marks the connection unhealthy, alerts once and pauses its sends once', async () => {
    const w = await newWorld('Health Auth');
    w.simA.controls.failAll('auth_failed');
    await start(w, 'health');
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
    expect(pauses).toEqual([{ tenantId: w.tenantId, connectionId: w.connA }]);
    expect(
      (
        await q<{ status: string }>(
          w,
          sql`select status from inbound.whatsapp_connection where id = ${w.connA}`,
        )
      )[0]?.status,
    ).toBe('disabled');
    await tick('health');
    await tick('health');
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
    expect(pauses).toHaveLength(1);
  });

  it('a single health read with ok false is inconclusive: no pause and no alert (the adapter answers ok false for a 429 or an outage too)', async () => {
    const w = await newWorld('Health NotOk');
    w.simA.controls.setHealth({ ok: false });
    await start(w, 'health');
    expect(pauses).toHaveLength(0);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(0);
  });

  it('a 429 storm (three rate_limited answers in a row) marks it unhealthy on the third, once', async () => {
    const w = await newWorld('Health Storm');
    wrapping = true;
    healthScript = ['rate_limited', 'rate_limited', 'rate_limited', 'rate_limited'];
    await start(w, 'health');
    await tick('health');
    expect(pauses).toEqual([]);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toEqual([]);
    await tick('health');
    expect(pauses).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
    await tick('health'); // the fourth answer: still unhealthy, no second alert or pause
    expect(pauses).toHaveLength(1);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
  });

  it('negative: rate_limited answers that are not in a row (a good answer between) never mark it unhealthy', async () => {
    const w = await newWorld('Health Streak');
    wrapping = true;
    healthScript = ['rate_limited', 'rate_limited', 'ok', 'rate_limited', 'rate_limited', 'ok'];
    await start(w, 'health');
    for (let i = 0; i < 5; i++) await tick('health');
    expect(calls.health).toHaveLength(6); // all six scripted readings really ran, so the empty lists below mean something
    expect(healthScript).toEqual([]);
    expect(pauses).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('repeated errors: three unavailable answers in a row are unhealthy; two are not', async () => {
    const two = await newWorld('Health Errors Two');
    wrapping = true;
    healthScript = ['unavailable', 'unavailable', 'ok'];
    await start(two, 'health');
    await tick('health');
    await tick('health');
    expect(pauses).toEqual([]);
    // the first world's health item re-arms and would take one of the second world's scripted answers on the next tick
    await (await t.raw('postgres')).query(
      `delete from platform.work_item where kind = '${kinds.HEALTH_KIND}'`,
    );
    const three = await newWorld('Health Errors Three');
    healthScript = ['unavailable', 'unavailable', 'unavailable'];
    await start(three, 'health');
    await tick('health');
    await tick('health');
    expect(pauses).toEqual([{ tenantId: three.tenantId, connectionId: three.connA }]);
  });

  it('M15-S5: an account with no template is neutral: never a pause or an alert, and it does not reset a running streak', async () => {
    // the health items of earlier worlds re-arm and would take this world's scripted answers
    await (await t.raw('postgres')).query(
      `delete from platform.work_item where kind = '${kinds.HEALTH_KIND}'`,
    );
    const w = await newWorld('Health No Templates');
    // the owner's rule (warn, don't block): many readings of an account with no template pause nothing
    w.simA.controls.setHealth({ ok: false, problem: 'no_templates' });
    await start(w, 'health');
    for (let i = 0; i < 4; i++) await tick('health');
    expect(pauses).toEqual([]);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toEqual([]);

    // and it is not a good reading either: two outages, a neutral reading, then a third outage is the third in a row
    wrapping = true;
    healthScript = ['unavailable', 'unavailable'];
    await tick('health');
    await tick('health');
    expect(pauses).toEqual([]);
    expect(healthScript).toEqual([]); // both scripted outages really ran
    await tick('health'); // no script left: the simulator answers no_templates again
    expect(pauses).toEqual([]);
    healthScript = ['unavailable'];
    await tick('health');
    expect(pauses).toEqual([{ tenantId: w.tenantId, connectionId: w.connA }]);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
  });

  it('M15-S5 (review M-3): after a good reading, an account with no template counts as an error step and pauses on the third', async () => {
    await (await t.raw('postgres')).query(
      `delete from platform.work_item where kind = '${kinds.HEALTH_KIND}'`,
    );
    const w = await newWorld('Health Templates Gone');
    // the first reading is good: the quality baseline is stored
    await start(w, 'health');
    expect(pauses).toEqual([]);
    // the templates that were there have gone: no longer neutral, three in a row pause once, with one alert
    w.simA.controls.setHealth({ ok: false, problem: 'no_templates' });
    await tick('health');
    await tick('health');
    expect(pauses).toEqual([]);
    await tick('health');
    expect(pauses).toEqual([{ tenantId: w.tenantId, connectionId: w.connA }]);
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(1);
  });

  it('recovery clears it with one alert and does not resume the sends; a later failure alerts and pauses again', async () => {
    const w = await newWorld('Health Recover');
    w.simA.controls.failAll('auth_failed');
    await start(w, 'health');
    expect(pauses).toHaveLength(1);
    w.simA.controls.failAll(undefined);
    await tick('health');
    await tick('health');
    expect(alerts.filter((a) => a.event === 'connection_recovered')).toHaveLength(1);
    expect(pauses).toHaveLength(1); // resuming is staff's action: the port only pauses
    expect(
      (
        await q<{ status: string }>(
          w,
          sql`select status from inbound.whatsapp_connection where id = ${w.connA}`,
        )
      )[0]?.status,
    ).toBe('disabled');
    // staff resume; the key fails again later
    await t.db.withConnector(w.tenantId, (tx) =>
      sql`update inbound.whatsapp_connection set status = 'active' where id = ${w.connA}`.execute(tx.db),
    );
    w.simA.controls.failAll('auth_failed');
    await tick('health');
    expect(alerts.filter((a) => a.event === 'connection_unhealthy')).toHaveLength(2);
    expect(pauses).toHaveLength(2);
  });
});

describe('M4-06 isolation: tenant A never reads or writes tenant B', () => {
  it("A's sync writes only A's rows and tasks; B's own sync works and writes only B's", async () => {
    const a = await newWorld('Isolation A');
    const b = await newWorld('Isolation B');
    const ba = await mkBooking(a, 'Quillon Iso A Test', new Date(clock.now().getTime() + 3 * DAY));
    const bb = await mkBooking(b, 'Quillon Iso B Test', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(a, ba);
    await queueSend(b, bb);
    setProvider(a.simA, 'appointment_reminder', { category: 'MARKETING' });
    setProvider(b.simA, 'appointment_reminder', { category: 'MARKETING' });
    await start(a, 'sync');
    expect((await tmplRow(a, a.tpl.appointment_reminder))?.meta_category).toBe('MARKETING');
    expect(await tasksOf(a, 'deadline')).toHaveLength(1);
    // B is untouched by A's run
    expect(await tmplRow(b, b.tpl.appointment_reminder)).toMatchObject({
      meta_category: 'UTILITY',
      last_synced_at: null,
    });
    expect(await tasksOf(b, 'deadline')).toEqual([]);
    expect(await tasksOf(b, 'admin_alert')).toEqual([]);
    // B can see and sync its own
    await start(b, 'sync');
    expect((await tasksOf(b, 'deadline')).map((x) => x.booking_id)).toEqual([bb.bookingId]);
    expect(await tasksOf(a, 'deadline')).toHaveLength(1);
    expect(await tasksOf(a, 'admin_alert')).toHaveLength(1);
  });

  it("a work item of tenant B naming tenant A's connection ends dead connection_missing: the channel is never built, A's rows are untouched; B's own sync still runs", async () => {
    const a = await newWorld('Isolation C');
    const b = await newWorld('Isolation D');
    setProvider(a.simA, 'appointment_reminder', { status: 'PAUSED' });
    for (const [which, kind] of [
      ['sync', kinds.TEMPLATE_SYNC_KIND],
      ['health', kinds.HEALTH_KIND],
      ['reconcile', kinds.RECONCILE_KIND],
    ] as const) {
      await inTx(b, (tx) => SCHEDULE()[which](tx, registry, clock, a.connA, uuidv7(), clock.now()));
      await drainB();
      const item = (await workItems(b, a.connA, kind))[0];
      expect(item, which).toMatchObject({ state: 'dead', last_error_code: 'connection_missing' });
    }
    expect(channelCalls).not.toContain(a.connA);
    expect(await tmplRow(a, a.tpl.appointment_reminder)).toMatchObject({
      meta_status: 'APPROVED',
      last_synced_at: null,
    });
    await start(b, 'sync');
    expect(channelCalls).toContain(b.connA); // the channel IS built for its own connection (so the negative above can fail)
    expect((await tmplRow(b, b.tpl.appointment_reminder))?.last_synced_at?.getTime()).toBe(
      clock.now().getTime(),
    );
  });

  it("a reconcile of tenant A never applies a status to tenant B's attempt", async () => {
    const a = await newWorld('Isolation E');
    const b = await newWorld('Isolation F');
    const bk = await mkBooking(b, 'Quillon Iso F Test', new Date(clock.now().getTime() + 3 * DAY));
    const attemptId = await queueSend(b, bk);
    await drainA();
    const msg = b.simA.controls.messages[0];
    b.simA.controls.applyStatus(msg?.providerMessageId as string, 'delivered');
    await start(a, 'reconcile');
    await tick('reconcile', Math.max(kinds.RECONCILE_MIN_AGE_MS, kinds.RECONCILE_INTERVAL_MS));
    expect((await attemptRow(b, attemptId))?.status).toBe('accepted'); // B's own reconcile has not run
    await start(b, 'reconcile');
    await tick('reconcile', Math.max(kinds.RECONCILE_MIN_AGE_MS, kinds.RECONCILE_INTERVAL_MS));
    expect((await attemptRow(b, attemptId))?.status).toBe('delivered');
  });
});

describe('M4-06: the new work kinds declare every field, re-arm themselves and end for a removed connection', () => {
  const makers: [string, () => ReturnType<typeof kinds.templateSyncKind>][] = [
    ['templateSyncKind', () => kinds.templateSyncKind(deps as never)],
    ['healthKind', () => kinds.healthKind(deps as never)],
    ['reconcileKind', () => kinds.reconcileKind(deps as never)],
  ];
  for (const [name, make] of makers)
    it(`${name} declares pool, priority, ordering key, expiry, pause, retry, lease, timeout and dead-letter owner`, () => {
      const k = make();
      expect(validateKind(k)).toEqual([]);
      for (const f of [
        'pool',
        'priority',
        'orderingKey',
        'expiry',
        'pause',
        'retry',
        'leaseMs',
        'timeoutMs',
        'deadLetterOwner',
        'handler',
      ])
        expect((k as unknown as Record<string, unknown>)[f], f).not.toBeUndefined();
      expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
      expect(['a', 'b']).toContain(k.pool);
    });

  it('the three kinds have distinct names', () => {
    expect(new Set([kinds.TEMPLATE_SYNC_KIND, kinds.HEALTH_KIND, kinds.RECONCILE_KIND]).size).toBe(3);
    expect(makers.map(([, m]) => m().name).sort()).toEqual(
      [kinds.TEMPLATE_SYNC_KIND, kinds.HEALTH_KIND, kinds.RECONCILE_KIND].sort(),
    );
  });

  for (const which of ['sync', 'health', 'reconcile'] as const)
    it(`${which}: after a run exactly one item waits at now + interval; a removed connection ends the chain`, async () => {
      const w = await newWorld(`Rearm ${which}`);
      const kind = {
        sync: kinds.TEMPLATE_SYNC_KIND,
        health: kinds.HEALTH_KIND,
        reconcile: kinds.RECONCILE_KIND,
      }[which];
      await start(w, which);
      const waiting = (await workItems(w, w.connA, kind)).filter((i) => i.state === 'ready');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.not_before.getTime()).toBe(clock.now().getTime() + INTERVAL()[which]);
      await t.db.withConnector(w.tenantId, (tx) =>
        sql`update inbound.whatsapp_connection set status = 'removed' where id = ${w.connA}`.execute(tx.db),
      );
      await tick(which);
      expect((await workItems(w, w.connA, kind)).filter((i) => i.state === 'ready')).toEqual([]);
    });
});

describe('M4-06: logs, alerts and task args carry no number, text, name, provider message id or callback URL', () => {
  it('a full run of sync, health and reconcile with a change, a fall, an outage and a repair leaves none of them anywhere', async () => {
    const w = await newWorld('Privacy');
    wrapping = true;
    const b = await mkBooking(w, 'Quillon Privacy Zebra', new Date(clock.now().getTime() + 3 * DAY));
    const attemptId = await queueSend(w, b);
    setProvider(w.simA, 'appointment_reminder', { category: 'MARKETING' });
    const hook = await w.simA.channel.registerWebhook({ callbackUrl: OUR_URL, events: ['message_received'] });
    w.simA.controls.disableWebhook(hook.providerWebhookId);
    await start(w, 'sync');
    await start(w, 'reconcile');
    w.simA.controls.setHealth({ qualityRating: 'low' });
    await start(w, 'health');
    await tick('health');
    w.simA.controls.setHealth({ ok: false });
    await tick('health');
    // a send and a repair
    const c = await mkBooking(w, 'Quillon Privacy Yak', new Date(clock.now().getTime() + 3 * DAY));
    await queueSend(w, c, 'spring_checkup_offer');
    await t.db.withConnector(w.tenantId, (tx) =>
      sql`update inbound.whatsapp_connection set status = 'active' where id = ${w.connA}`.execute(tx.db),
    );
    await drainA();
    const msg = w.simA.controls.messages[0];
    const providerIds = w.simA.controls.messages.map((m) => m.providerMessageId);
    if (msg) w.simA.controls.applyStatus(msg.providerMessageId, 'delivered');
    await tick('reconcile', Math.max(kinds.RECONCILE_MIN_AGE_MS, kinds.RECONCILE_INTERVAL_MS));

    const tasks = await q(w, sql`select title, type_code, execution_key, to_jsonb(t) as j from task.task t`);
    const items = await q(
      w,
      sql`select to_jsonb(w) as j from platform.work_item w where kind in (${kinds.TEMPLATE_SYNC_KIND}, ${kinds.HEALTH_KIND}, ${kinds.RECONCILE_KIND})`,
    );
    const everything = JSON.stringify({
      logLines,
      alerts,
      taskCalls,
      tasks,
      items,
      metrics: metrics.snapshot(),
    });
    for (const secret of [
      b.digits,
      c.digits,
      'Test Person',
      'Quillon',
      'Zebra',
      'Yak',
      OUR_URL,
      'tok-7f3a91c2d4',
      ...providerIds,
      hook.providerWebhookId,
    ])
      expect(everything, String(secret)).not.toContain(String(secret));
    expect(attemptId).toBeDefined();
    expect(alerts.length).toBeGreaterThan(0); // the scan saw real alerts
    expect(tasks.length).toBeGreaterThan(0);
  });
});
