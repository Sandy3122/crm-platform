// M16-11b part 2: a rig for the tests of "events fill the record". It does what the product does: real commands (a lead, a stage move,
// a visit, a link) publish real business events on the runtime's bus, the work queue is drained by real workers, and the tests then
// read the rows of `adresult.ad_result`. Nothing here knows how the consumer is built, so the cases stay true when it changes.
// Synthetic data only. Time comes from the TestClock the caller passes.
import type { Client } from 'pg';
import { composeRuntime } from '../../src/app/compose.ts';
import {
  type AdPlatform,
  type AdResultCtx,
  type AdRuleInput,
  createAdRule,
  setAdResultMode,
} from '../../src/modules/adresult/index.ts';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx, linkAttendee, moveStage } from '../../src/modules/inquiry/index.ts';
import { cancelBooking, recordAttendance } from '../../src/platform/booking/index.ts';
import type { TestClock } from '../../src/platform/clock/index.ts';
import type { Origin } from '../../src/platform/db/schema.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WorkerPool } from '../../src/platform/work/index.ts';
import { MINUTE, type World, word, world } from './ad-result.ts';
import type { makeTenant, TestDb } from './db.ts';

export type Tenant = Awaited<ReturnType<typeof makeTenant>>;
export type Runtime = ReturnType<typeof composeRuntime>;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export { MINUTE, type World, word };

export interface Rig {
  t: TestDb;
  root: Client;
  clock: TestClock;
  runtime: Runtime;
}

/** the runtime of the product (its registry and its bus, with every consumer subscribed) on the test database */
export function rig(t: TestDb, root: Client, clock: TestClock): Rig {
  return { t, root, clock, runtime: composeRuntime(t.db, clock) };
}

export async function business(r: Rig, label: string, country: 'AE' | 'IN' = 'AE'): Promise<World> {
  const tn = await (await import('./db.ts')).makeTenant(r.t.db, `Ad events ${label} ${word()}`, country);
  return world(r.t, r.root, r.clock, r.runtime.registry, tn);
}

const actor = () => ({ actorType: 'system' as const, actorId: null, correlationId: uuidv7() });
/** the context of a command: the runtime's bus, so the event is published and its consumers are queued */
export const ictx = (r: Rig, tx: InquiryCtx['tx'], origin: Origin = 'user'): InquiryCtx =>
  ({
    tx,
    clock: r.clock,
    registry: r.runtime.registry,
    bus: r.runtime.bus,
    reporting: r.runtime.reporting,
    actor: actor(),
    origin,
  }) as unknown as InquiryCtx;
export const actx = (r: Rig, tx: InquiryCtx['tx']): AdResultCtx => ({
  tx,
  clock: r.clock,
  actor: actor(),
});

export type Click = 'none' | 'meta' | 'google';
export interface LeadOptions {
  click?: Click;
  /** `captured` (default) or `imported:<system>` */
  provenance?: string;
  origin?: Origin;
  locationId?: string;
  /** when the ad was clicked (default: when the lead is stored) */
  clickedAt?: Date;
}
export interface Lead {
  id: string;
  contactId: string;
}

/** a person and a lead with the click id of the platform asked for (or none). The lead's result seed is made by the module. */
export async function newLead(r: Rig, w: World, o: LeadOptions = {}): Promise<Lead> {
  return r.t.db.withTenant(w.tn.tenantId, async (tx) => {
    const c = ictx(r, tx, o.origin ?? 'user');
    const k = await createContact(c as unknown as ContactCtx, {
      name: `Ad Events Lead ${word()}`,
      locationId: o.locationId ?? w.locationId,
    });
    const click = o.click ?? 'meta';
    const i = await createInquiry(c, {
      contactId: k.id,
      locationId: o.locationId ?? w.locationId,
      ...(o.provenance ? { provenance: o.provenance } : {}),
      ...(click === 'meta' ? { identifiers: { metaLeadId: `l${word()}${word()}` } } : {}),
      ...(click === 'google'
        ? {
            visit: {
              clickIds: { gclid: `Cj0${word()}${word()}` },
              ...(o.clickedAt ? { clickedAt: o.clickedAt } : {}),
            },
          }
        : {}),
    } as never);
    return { id: i.id, contactId: k.id };
  });
}

export const move = (r: Rig, w: World, leadId: string, stageKey: string, origin: Origin = 'user') =>
  r.t.db.withTenant(w.tn.tenantId, (tx) =>
    moveStage(ictx(r, tx, origin), leadId, { stageId: w.stages[stageKey] as string }),
  );

/** a visit of the person (a booking with one attendee), booked or attended at `when`; the attendee's id */
export async function visit(
  r: Rig,
  w: World,
  contactId: string,
  when: Date,
  attended: boolean,
  sameBooking?: string,
): Promise<string> {
  let booking = sameBooking;
  if (!booking) {
    const svc = (
      await r.root.query(
        `insert into platform.booking_service (tenant_id, name, duration_minutes) values ($1, $2, 30) returning id`,
        [w.tn.tenantId, `Check-up ${word()}`],
      )
    ).rows[0].id as string;
    booking = (
      await r.root.query(
        `insert into platform.booking (tenant_id, location_id, service_id, starts_at, ends_at, capacity, updated_at)
         values ($1, $2, $3, $4, $5, 5, $4) returning id`,
        [w.tn.tenantId, w.locationId, svc, when, new Date(when.getTime() + 30 * MINUTE)],
      )
    ).rows[0].id as string;
  }
  return (
    await r.root.query(
      `insert into platform.booking_attendee (tenant_id, booking_id, contact_id, status, attended_at, updated_at)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [w.tn.tenantId, booking, contactId, attended ? 'attended' : 'booked', attended ? when : null, when],
    )
  ).rows[0].id as string;
}

export const link = (r: Rig, w: World, leadId: string, attendeeId: string) =>
  r.t.db.withTenant(w.tn.tenantId, (tx) =>
    linkAttendee(ictx(r, tx), leadId, { bookingAttendeeId: attendeeId, method: 'exact' }),
  );

/** the mode of a platform (live stores the moment: what happened before it is not sent) */
export const mode = (r: Rig, w: World, platform: AdPlatform, m: 'off' | 'test' | 'live') =>
  r.t.db.withTenant(w.tn.tenantId, (tx) => setAdResultMode(actx(r, tx), platform, m));
export const rule = (r: Rig, w: World, i: Partial<AdRuleInput> & { event: AdRuleInput['event'] }) =>
  r.t.db.withTenant(w.tn.tenantId, (tx) =>
    createAdRule(actx(r, tx), {
      platform: 'meta',
      target: `Target ${word()}`,
      waitMinutes: 0,
      ...i,
    } as AdRuleInput),
  );

/** every pool, every worker, until nothing is left that is due (events and the consumers they queued) */
export async function drain(r: Rig, workers = 2): Promise<number> {
  let total = 0;
  for (let round = 0; round < 60; round++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      for (let k = 0; k < workers; k++)
        n += (
          await new WorkerPool(r.t.db, r.runtime.registry, r.clock, {
            pool,
            workerId: `ad-events-${pool}-${k}`,
            concurrency: 2,
          }).runOnce()
        ).length;
    total += n;
    if (n === 0) return total;
  }
  throw new Error('the work queue did not drain');
}

export interface ResultRow {
  id: string;
  inquiry_id: string;
  platform: string;
  channel: string;
  target: string;
  event: string;
  state: string;
  reason: string | null;
  event_id: string | null;
  occurred_at: Date;
  next_attempt_at: Date | null;
  first_attempt_at: Date | null;
  finished_at: Date | null;
  attempts: number;
}
export async function results(r: Rig, leadId: string): Promise<ResultRow[]> {
  return (
    await r.root.query(
      `select id, inquiry_id, platform, channel, target, event, state, reason, event_id, occurred_at, next_attempt_at,
              first_attempt_at, finished_at, attempts
         from adresult.ad_result where inquiry_id = $1 order by target, platform, channel`,
      [leadId],
    )
  ).rows as ResultRow[];
}
export const resultsOf = async (r: Rig, tenantId: string): Promise<ResultRow[]> =>
  (
    await r.root.query(
      `select id, inquiry_id, platform, channel, target, event, state, reason, event_id, occurred_at, next_attempt_at,
              first_attempt_at, finished_at, attempts
         from adresult.ad_result where tenant_id = $1 order by id`,
      [tenantId],
    )
  ).rows as ResultRow[];

const bookingEvents = (r: Rig, origin: Origin = 'user') => ({
  bus: r.runtime.bus,
  origin,
  correlationId: uuidv7(),
});
export const bookingOf = async (r: Rig, attendeeId: string): Promise<string> =>
  (await r.root.query('select booking_id from platform.booking_attendee where id = $1', [attendeeId])).rows[0]
    .booking_id as string;

/** the visit seat is marked attended now (staff action: publishes `attendance.changed` and `attendance.attended`) */
export async function attend(r: Rig, w: World, attendeeId: string): Promise<void> {
  const bookingId = await bookingOf(r, attendeeId);
  await r.t.db.withTenant(w.tn.tenantId, (tx) =>
    recordAttendance(
      tx,
      { clock: r.clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: bookingEvents(r) },
      { bookingId, attendeeId, action: 'attended' },
    ),
  );
}
/** the whole visit is cancelled (publishes `booking.cancelled`) */
export async function cancelVisit(r: Rig, w: World, attendeeId: string): Promise<void> {
  const bookingId = await bookingOf(r, attendeeId);
  await r.t.db.withTenant(w.tn.tenantId, (tx) =>
    cancelBooking(tx, { clock: r.clock, events: bookingEvents(r) }, { bookingId, reason: 'planned' }),
  );
}
/** an event as the product publishes it, about a lead (the stage move and the like are real commands; this is for the rest) */
export async function publish(r: Rig, w: World, type: string, leadId: string): Promise<void> {
  await r.t.db.withTenant(w.tn.tenantId, async (tx) => {
    await r.runtime.bus.emit(tx, {
      type,
      origin: 'user',
      entityType: 'inquiry',
      entityId: leadId,
      entityVersion: 1,
      correlationId: uuidv7(),
    });
  });
}
/** the lead's result seed, as the database holds it */
export const seedOf = async (r: Rig, leadId: string): Promise<string | undefined> =>
  (
    await r.root.query(
      'select result_seed from inquiry.first_touch_identifier where inquiry_id = $1 and result_seed is not null limit 1',
      [leadId],
    )
  ).rows[0]?.result_seed as string | undefined;

/** a run of the application as `tenant`: what the sender and the checks do, in one short transaction */
export const asTenant = <T>(r: Rig, w: World, f: (tx: InquiryCtx['tx']) => Promise<T>): Promise<T> =>
  r.t.db.withTenant(w.tn.tenantId, f);
