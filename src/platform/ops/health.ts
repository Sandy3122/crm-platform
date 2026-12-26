// System health of the operator console (M17-19, PADR-102 point 8): per business and in total, what is in trouble, as
// COUNTS and the age of the oldest only. Never a payload, an error text, a phone number, a page name, a customer or a
// person: every answer field below is a code from HEALTH_CODES, a number, an id, a state code, a time, or the business's
// own name (as the Businesses list and the Money page show it).
//
// Where each number comes from:
//  * the work queue, for every business in ONE statement by the dispatcher role (src/platform/work/telemetry.ts
//    workTroubleByTenant): dead letters, outcome unknown, items past their expiry, leases that ended without an outcome;
//  * inside each business, in its OWN tenant transaction (row level security: that business only), one statement: failing
//    webhook endpoints and dead deliveries (partner deliveries, the change feed's included), broken WhatsApp connections,
//    broken Meta lead-ad pages, a broken Unite connection, and messages held;
//  * sources a module registers for its own tables (the adresult module counts its Meta and Google ad connections), the
//    way the dashboard's queue sources work (src/platform/reporting/queues.ts).
// The businesses with work in trouble are opened first, then the others newest first, at most MAX_OPENED per request;
// past that the answer says `complete: false`. A business that cannot be read never fails the page: it is counted as
// unreadable and its id and error code go to the route's log. Reads write no activity-log row (M17-06).
import type { Database, TenantTx } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { liveBusinessIds, tenantStateOf } from '../tenancy/index.ts';
import { type WorkTrouble, workTroubleByTenant } from '../work/index.ts';

export const HEALTH_CODES = [
  // background tasks (the work queue)
  'work_dead',
  'work_outcome_unknown',
  'work_expired',
  'work_stuck_lease',
  // partner deliveries (webhooks; the change feed is delivered through them)
  'webhook_endpoint_failing',
  'webhook_delivery_dead',
  // connections
  'whatsapp_broken',
  'meta_page_broken',
  'meta_ads_broken',
  'google_ads_broken',
  'unite_broken',
  // messages held
  'messages_held',
] as const;
export type HealthCode = (typeof HEALTH_CODES)[number];
const isHealthCode = (c: string): c is HealthCode => (HEALTH_CODES as readonly string[]).includes(c);

/** One thing in trouble inside one business, as a source reads it. */
export interface HealthSignal {
  code: HealthCode;
  count: number;
  /** the moment the oldest one is measured from (see each code); null when none, or when the row does not tell */
  oldestAt: Date | null;
}

/**
 * A module's own health numbers, read inside one business's tenant transaction (the module owns those tables, so it counts
 * them itself; the platform never reads them). Codes from HEALTH_CODES only: anything else is dropped, never shown.
 */
export interface OpsHealthSource {
  key: string;
  read(tx: TenantTx, now: Date): Promise<HealthSignal[]>;
}

/** One entry of an answer: a code, a count and the age of the oldest in whole seconds. */
export interface HealthEntry {
  code: HealthCode;
  count: number;
  oldestSeconds: number | null;
}

export interface BusinessHealthRow {
  id: string;
  name: string;
  state: 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';
  mode: 'normal' | 'maintenance';
  /** only the codes with a count above zero, in HEALTH_CODES order */
  signals: HealthEntry[];
}

export interface SystemHealth {
  checkedAt: string;
  /** every code, zeros included, over the businesses read */
  totals: HealthEntry[];
  /** the businesses with at least one thing in trouble, the most first */
  businesses: BusinessHealthRow[];
  /** businesses read */
  opened: number;
  /** businesses not read because of the limit (complete is then false) */
  notOpened: number;
  /** businesses that could not be read just now */
  unreadable: number;
  complete: boolean;
  /** for the route's log only, never sent: the ids that could not be read and their error codes */
  unreadableIds: { id: string; code: string }[];
}

export interface OneBusinessHealth {
  checkedAt: string;
  businessId: string;
  /** every code, zeros included */
  signals: HealthEntry[];
}

/** The most businesses one system-health request opens. */
export const MAX_OPENED = 500;
/** businesses read at the same time (each is one short transaction on the application pool) */
const PARALLEL = 4;
/** a send still queued this long after it was asked for is held (it normally leaves within seconds) */
export const HELD_AFTER_MS = 60 * 60_000;

const at = (d: Date | string | null): Date | null => (d === null ? null : new Date(d));

/**
 * The platform's own numbers inside one business (row level security: this business only). One statement, counts and
 * times only; no column that holds a text of the business's or its customers' is read, except the business's own name.
 *  webhook_endpoint_failing  failing, paused or disabled endpoints (not deleted); since they started failing
 *  webhook_delivery_dead     deliveries that gave up (kept 30 days); since they gave up
 *  whatsapp_broken           connections not removed that are unhealthy, need a new key, or went silent; since the last
 *                            event from the provider (or since connected)
 *  meta_page_broken          lead-ad pages that are active with a token or access problem, or whose unsubscribe was not
 *                            confirmed; since the last lead fetched (or since connected)
 *  unite_broken              an active Unite connection marked unhealthy; since its last good call (or since made)
 *  messages_held             sends still queued an hour after they were asked for (a suspension, maintenance, a paused
 *                            connection or workflow, or the contact-time window holds them); since asked for
 */
async function readPlatformSignals(
  tx: TenantTx,
  businessId: string,
  now: Date,
): Promise<{ name: string; signals: HealthSignal[] } | null> {
  const heldBefore = new Date(now.getTime() - HELD_AFTER_MS);
  const r = (
    await sql<{
      name: string;
      ep_n: string;
      ep_at: Date | null;
      dl_n: string;
      dl_at: Date | null;
      wa_n: string;
      wa_at: Date | null;
      mp_n: string;
      mp_at: Date | null;
      un_n: string;
      un_at: Date | null;
      held_n: string;
      held_at: Date | null;
    }>`
      select t.name, ep.n as ep_n, ep.at as ep_at, dl.n as dl_n, dl.at as dl_at, wa.n as wa_n, wa.at as wa_at,
             mp.n as mp_n, mp.at as mp_at, un.n as un_n, un.at as un_at, held.n as held_n, held.at as held_at
        from platform.tenant t,
             (select count(*) as n, min(coalesce(failing_since, state_changed_at)) as at
                from platform.webhook_endpoint
               where deleted_at is null and state in ('failing', 'paused', 'disabled')) ep,
             (select count(*) as n, min(finished_at) as at
                from platform.webhook_delivery where state = 'dead') dl,
             (select count(*) as n, min(coalesce(c.last_event_at, c.created_at)) as at
                from inbound.whatsapp_connection c
                left join inbound.connection_health h on h.connection_id = c.id
               where c.status <> 'removed'
                 and (coalesce(h.unhealthy, false) or coalesce(h.needs_rotation, false) or c.silence_alert_open)) wa,
             (select count(*) as n, min(coalesce(last_success_at, connected_at)) as at
                from inbound.meta_page_connection
               where status = 'unsubscribe_unconfirmed' or (status = 'active' and health <> 'ok')) mp,
             (select count(*) as n, min(coalesce(last_success_at, created_at)) as at
                from platform.unite_connection where state = 'active' and health = 'unhealthy') un,
             (select count(*) as n, min(created_at) as at
                from inbound.message_attempt where status = 'queued' and created_at <= ${heldBefore}) held
       where t.id = ${businessId}`.execute(tx.db)
  ).rows[0];
  if (!r) return null;
  const s = (code: HealthCode, n: string, oldest: Date | null): HealthSignal => ({
    code,
    count: Number(n),
    oldestAt: at(oldest),
  });
  return {
    name: r.name,
    signals: [
      s('webhook_endpoint_failing', r.ep_n, r.ep_at),
      s('webhook_delivery_dead', r.dl_n, r.dl_at),
      s('whatsapp_broken', r.wa_n, r.wa_at),
      s('meta_page_broken', r.mp_n, r.mp_at),
      s('unite_broken', r.un_n, r.un_at),
      s('messages_held', r.held_n, r.held_at),
    ],
  };
}

const workSignals = (w: WorkTrouble | undefined): HealthSignal[] =>
  w
    ? [
        { code: 'work_dead', count: w.dead, oldestAt: w.deadOldestAt },
        { code: 'work_outcome_unknown', count: w.outcomeUnknown, oldestAt: w.outcomeUnknownOldestAt },
        { code: 'work_expired', count: w.expired, oldestAt: w.expiredOldestAt },
        { code: 'work_stuck_lease', count: w.stuckLeases, oldestAt: w.stuckLeasesOldestAt },
      ]
    : [];

/** Codes, counts and ages in HEALTH_CODES order; `all` keeps the zeros. Signals of one code are added up. */
function entries(signals: readonly HealthSignal[], now: Date, all: boolean): HealthEntry[] {
  const by = new Map<HealthCode, { count: number; oldest: Date | null }>();
  for (const s of signals) {
    if (!isHealthCode(s.code) || !Number.isFinite(s.count) || s.count <= 0) continue;
    const e = by.get(s.code) ?? { count: 0, oldest: null };
    e.count += Math.trunc(s.count);
    if (s.oldestAt && !Number.isNaN(s.oldestAt.getTime()) && (!e.oldest || s.oldestAt < e.oldest))
      e.oldest = s.oldestAt;
    by.set(s.code, e);
  }
  const out: HealthEntry[] = [];
  for (const code of HEALTH_CODES) {
    const e = by.get(code);
    if (!e && !all) continue;
    out.push({
      code,
      count: e?.count ?? 0,
      oldestSeconds: e?.oldest ? Math.max(0, Math.floor((now.getTime() - e.oldest.getTime()) / 1000)) : null,
    });
  }
  return out;
}

/** One business's tenant-side signals: the platform's and every source's, in one tenant transaction. */
async function readBusiness(
  db: Database,
  businessId: string,
  now: Date,
  sources: readonly OpsHealthSource[],
): Promise<{ name: string; signals: HealthSignal[] } | null> {
  return db.withTenant(businessId, async (tx) => {
    const own = await readPlatformSignals(tx, businessId, now);
    if (!own) return null;
    for (const source of sources) {
      for (const s of await source.read(tx, now)) if (isHealthCode(s.code)) own.signals.push(s);
    }
    return own;
  });
}

type Read = { found: { name: string; signals: HealthSignal[] } | null } | { error: string };

/** One business read, its failure caught (an error code only: never a message that could carry data). */
async function tryRead(
  db: Database,
  id: string,
  now: Date,
  sources: readonly OpsHealthSource[],
): Promise<Read> {
  try {
    return { found: await readBusiness(db, id, now, sources) };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return { error: typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'read_failed' };
  }
}

/** Runs `fn` over `items`, at most `n` at a time, keeping the order. */
async function mapLimited<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

const total = (signals: readonly HealthEntry[]) => signals.reduce((n, s) => n + s.count, 0);

/** System health across every business (the System health page). */
/** Background tasks and broken connections stop work, so they come before deliveries and held messages. */
const URGENT: ReadonlySet<HealthCode> = new Set<HealthCode>([
  'work_dead',
  'work_outcome_unknown',
  'work_expired',
  'work_stuck_lease',
  'whatsapp_broken',
  'meta_page_broken',
  'meta_ads_broken',
  'google_ads_broken',
  'unite_broken',
]);
const urgent = (r: BusinessHealthRow) => (r.signals.some((s) => URGENT.has(s.code)) ? 1 : 0);
const oldest = (r: BusinessHealthRow) => Math.max(0, ...r.signals.map((s) => s.oldestSeconds ?? 0));

/** Worst first: urgent areas first, then the oldest trouble, then the most, then by id (a stable order). */
function worstFirst(a: BusinessHealthRow, b: BusinessHealthRow): number {
  return (
    urgent(b) - urgent(a) ||
    oldest(b) - oldest(a) ||
    total(b.signals) - total(a.signals) ||
    (a.id < b.id ? 1 : -1)
  );
}

export async function systemHealth(
  db: Database,
  now: Date,
  sources: readonly OpsHealthSource[] = [],
  limit = MAX_OPENED,
): Promise<SystemHealth> {
  const work = await workTroubleByTenant(db, now);
  const workOf = new Map(work.map((w) => [w.tenantId, w]));
  const { rows, total: all } = await liveBusinessIds(db, limit, [...workOf.keys()]);
  const reads = await mapLimited(rows, PARALLEL, (r) => tryRead(db, r.id, now, sources));
  const unreadableIds: SystemHealth['unreadableIds'] = [];
  const businesses: BusinessHealthRow[] = [];
  const everything: HealthSignal[] = [];
  reads.forEach((read, i) => {
    const r = rows[i] as (typeof rows)[number];
    const fromWork = workSignals(workOf.get(r.id));
    everything.push(...fromWork);
    if ('error' in read) {
      unreadableIds.push({ id: r.id, code: read.error });
      return;
    }
    if (!read.found) return;
    everything.push(...read.found.signals);
    const signals = entries([...fromWork, ...read.found.signals], now, false);
    if (signals.length === 0) return;
    businesses.push({
      id: r.id,
      name: read.found.name,
      state: r.state as BusinessHealthRow['state'],
      mode: r.mode as BusinessHealthRow['mode'],
      signals,
    });
  });
  businesses.sort(worstFirst);
  const notOpened = Math.max(0, all - rows.length);
  return {
    checkedAt: now.toISOString(),
    totals: entries(everything, now, true),
    businesses,
    opened: rows.length,
    notOpened,
    unreadable: unreadableIds.length,
    complete: notOpened === 0 && unreadableIds.length === 0,
    unreadableIds,
  };
}

/** One business's health (the section on its page), or null for an id that is not a business (or not a uuid). */
export async function businessHealth(
  db: Database,
  businessId: string,
  now: Date,
  sources: readonly OpsHealthSource[] = [],
): Promise<OneBusinessHealth | null> {
  if (!isUuid(businessId)) return null;
  const state = await tenantStateOf(db, businessId);
  if (state === null || state === 'deleted') return null; // a deleted business answers like an unknown one
  const [work] = await workTroubleByTenant(db, now, businessId);
  const found = await readBusiness(db, businessId, now, sources);
  if (!found) return null;
  return {
    checkedAt: now.toISOString(),
    businessId,
    signals: entries([...workSignals(work), ...found.signals], now, true),
  };
}
