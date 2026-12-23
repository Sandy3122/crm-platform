// The usage answer (M11-04; PADR-022, PADR-082 point 2, PADR-097): GET /v1/usage, behind `usage.view`, checked before
// anything is read. One tenant transaction under row level security: the tenant is the session's or the token's, never
// a parameter (a query string is ignored). Codes and numbers only: no name, no address, no amount.
//
// For every limit of the catalogue: its kind, the plan's value, the tenant's override (or null) and the effective value
// (the same merge the plan-limit check uses). An allowance adds this month's counter: used, period, warned level,
// over_since and grace_ends_at (over_since + the 7-day grace). A cap adds `current`, the count the cap check counts
// (Locations, staff seats with open invites, Contact tag definitions through their published read view, exports
// requested today), or null for
// a cap that is not counted per tenant (webhook endpoints do not exist yet; tags per Contact is per Contact). Plus this
// month's WhatsApp volume by category, counted from the stored outbound attempts that reached the provider.
import type { FastifyInstance } from 'fastify';
import { periodOf } from '../../automation/usage.ts';
import type { Clock } from '../../clock/index.ts';
import { sql, type TenantTx } from '../../db/index.ts';
import { countExportsToday } from '../../export/index.ts';
import { countStaffSeats } from '../../identity/seats.ts';
import { GRACE_DAYS, LIMITS, type LimitKind, type LimitName, PLANS } from '../../limits/index.ts';
import { mergeLimits } from '../../limits/resolver.ts';
import { HISTORY_ONLY } from '../../messaging/connection.ts';
import type { Pipeline } from '../auth.ts';

const VIEW = 'usage.view';
const DAY_MS = 86_400_000;
const NAMES = Object.keys(LIMITS) as LimitName[];
/** an attempt the provider took: the volume a tenant is billed for by the provider */
const REACHED_PROVIDER = ['accepted', 'sent', 'delivered', 'read'] as const;

interface LimitEntry {
  name: LimitName;
  kind: LimitKind;
  plan_value: number;
  override: number | null;
  effective: number;
  used?: number;
  period?: string;
  warned?: number;
  over_since?: string | null;
  grace_ends_at?: string | null;
  current?: number | null;
}

const usable = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

async function capCounts(tx: TenantTx, now: Date): Promise<Partial<Record<LimitName, number>>> {
  const r = await sql<{ locations: string; tags: string }>`
    select (select count(*) from platform.location)::text as locations,
           (select count(*) from platform.rv_contact_tag_definition)::text as tags`.execute(tx.db);
  return {
    locations: Number(r.rows[0]?.locations ?? 0),
    staff: await countStaffSeats(tx, now),
    contact_tag_definitions: Number(r.rows[0]?.tags ?? 0),
    // M11-11: the exports requested today (UTC), the count the daily export cap is checked against
    exports_per_day: await countExportsToday(tx, now),
  };
}

/**
 * This month's outbound WhatsApp sends by category. Marketing: a deferrable send, or any send of a marketing template
 * (the effective category the send path decides on, never the caller's label). Service: a free-text reply inside the
 * window (no template). Transactional: the rest (booking messages, and a reply that used a utility template).
 * In a moved clinic the sends that came along as history (M12-04) are not counted: the old tenant made and counted them.
 */
async function whatsappVolume(
  tx: TenantTx,
  from: Date,
  to: Date,
): Promise<{ transactional: number; marketing: number; service: number }> {
  const r = await sql<{ transactional: string; marketing: string; service: string }>`
    select count(*) filter (where k = 'transactional')::text as transactional,
           count(*) filter (where k = 'marketing')::text as marketing,
           count(*) filter (where k = 'service')::text as service
      from (select case
                     when a.category = 'deferrable' or t.effective_category = 'marketing' then 'marketing'
                     when a.category = 'reply' and a.template_id is null then 'service'
                     else 'transactional'
                   end as k
              from inbound.message_attempt a
              left join inbound.whatsapp_template t on t.tenant_id = a.tenant_id and t.id = a.template_id
             where a.created_at >= ${from} and a.created_at < ${to}
               and a.status in (${sql.join([...REACHED_PROVIDER])})
               and not (exists (select 1 from platform.tenant m where m.move_source is not null)
                        and a.connection_id in (select c.id from inbound.whatsapp_connection c
                                                 where c.status = 'removed' and c.phone_number_id = ${HISTORY_ONLY}))) x`.execute(
    tx.db,
  );
  const row = r.rows[0];
  return {
    transactional: Number(row?.transactional ?? 0),
    marketing: Number(row?.marketing ?? 0),
    service: Number(row?.service ?? 0),
  };
}

export async function readUsage(tx: TenantTx, now: Date) {
  const period = periodOf(now);
  const plan = await tx.db
    .selectFrom('platform.tenant_plan as tp')
    .innerJoin('platform.plan as p', 'p.code', 'tp.plan_code')
    .select(['tp.plan_code', 'p.limits', 'tp.overrides'])
    .executeTakeFirst();
  // a tenant with no row is on plan 1 with no overrides (the resolver's rule)
  const planValues = plan ? mergeLimits(plan.limits, null) : { ...PLANS.plan1 };
  const effective = plan ? mergeLimits(plan.limits, plan.overrides) : { ...PLANS.plan1 };
  const overrides = (plan?.overrides ?? {}) as Record<string, unknown>;
  const counters = await sql<{ name: string; used: string; warned: number; over_since: Date | null }>`
    select name, used::text as used, warned, over_since from platform.usage_counter
     where period = ${period}::date`.execute(tx.db);
  const byName = new Map(counters.rows.map((c) => [c.name, c]));
  const caps = await capCounts(tx, now);

  const limits: LimitEntry[] = NAMES.map((name) => {
    const kind = LIMITS[name].kind;
    const o = overrides[name];
    const entry: LimitEntry = {
      name,
      kind,
      plan_value: planValues[name],
      override: usable(o) ? o : null,
      effective: effective[name],
    };
    if (kind === 'allowance') {
      const c = byName.get(name);
      const overSince = c?.over_since ?? null;
      entry.used = Number(c?.used ?? 0);
      entry.period = period;
      entry.warned = c?.warned ?? 0;
      entry.over_since = iso(overSince);
      entry.grace_ends_at = overSince
        ? new Date(new Date(overSince).getTime() + GRACE_DAYS * DAY_MS).toISOString()
        : null;
    } else if (kind === 'cap') {
      entry.current = caps[name] ?? null;
    }
    return entry;
  });

  const from = new Date(`${period}T00:00:00Z`);
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  return {
    plan: plan?.plan_code ?? 'plan1',
    period,
    limits,
    whatsapp: { period, by_category: await whatsappVolume(tx, from, to) },
  };
}

export function registerUsageRoutes(app: FastifyInstance, deps: { pipeline: Pipeline; clock: Clock }): void {
  const { pipeline, clock } = deps;
  app.get('/v1/usage', async (req, reply) => {
    const body = await pipeline.run(req, async (p) => {
      await p.access.require(VIEW);
      return readUsage(p.tx, clock.now());
    });
    return reply.header('cache-control', 'no-store').send(body);
  });
}
