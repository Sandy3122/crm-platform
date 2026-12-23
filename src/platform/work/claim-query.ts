// The claim statement of the work queue. Not part of the module's public interface: `claim` in index.ts runs it, and
// test/work-claim-plan.test.ts asks PostgreSQL for the plan of this very statement. Everything else calls `claim`.
import { sql } from '../db/index.ts';
import type { Pool } from './registry.ts';

export interface ClaimOptions {
  pool: Pool;
  workerId: string;
  batch: number;
  perTenantPerRound: number;
  inflightCapPerTenant: number;
  leaseMsByKind: Map<string, number>;
  defaultLeaseMs: number;
  now: Date;
}

/**
 * Whether a tenant's state and mode let an item run: the one rule of what is held, for the claim and for `heldNow` (M12-28).
 * `item` and the two others are names of this module's own statements.
 */
export const letsRun = (item: 'w' | 'x', state: string, mode: string) => sql<boolean>`(
      (${sql.ref(mode)} <> 'maintenance' or ${sql.ref(`${item}.runs_in_maintenance`)})
      and (${sql.ref(state)} <> 'suspended' or ${sql.ref(`${item}.runs_when_suspended`)})
      and (${sql.ref(state)} <> 'offboarding' or ${sql.ref(`${item}.runs_when_offboarding`)}))`;

// Claim rules (PADR-049 as built, PADR-069 spike findings):
// - tenants with ready work found by a loose index scan; per tenant at most perTenantPerRound items
//   and never above its in-flight cap in this pool;
// - within the round: priority class, then the tenant served least recently, then age;
// - ordering key: only the oldest ready item of a key, and only while none of that key is claimed;
// - only kinds registered in this deployment's pool (an old worker never takes a new kind);
// - tenant state: provisioning and deleted tenants are not served; an offboarding tenant only its items that run
//   when offboarding (M11-14: the export and its cleanup); maintenance holds every kind that does not run in
//   maintenance; suspension holds every kind that does not run when suspended;
// - expired leases are reclaimed (attempt + 1 fences the previous worker);
// - the lock step repeats the whole eligibility rule (READ COMMITTED re-check on the newest row).
export const CLAIM = (o: ClaimOptions) => {
  const kinds = [...o.leaseMsByKind.keys()];
  const leases = [...o.leaseMsByKind.values()].map((ms) => ms / 1000);
  return sql<{
    id: string;
    tenant_id: string;
    kind: string;
    attempt: number;
    ordering_key: string | null;
    drop_after: Date | null;
    not_before: Date;
    reclaimed: boolean;
  }>`
with recursive tenants as (
  (select w.tenant_id from platform.work_item w
     where w.pool = ${o.pool} and w.state = 'ready' order by w.tenant_id limit 1)
  union all
  select (select w.tenant_id from platform.work_item w
            where w.pool = ${o.pool} and w.state = 'ready' and w.tenant_id > t.tenant_id
            order by w.tenant_id limit 1)
    from tenants t where t.tenant_id is not null
),
eligible as (
  select t.tenant_id, tn.state as tstate, tn.mode as tmode,
         greatest(${o.inflightCapPerTenant}::int - (select count(*) from platform.work_item c
                   where c.pool = ${o.pool} and c.tenant_id = t.tenant_id
                     and c.state = 'claimed' and c.lease_until > ${o.now}), 0) as room,
         (select max(c.claimed_at) from platform.work_item c
           where c.pool = ${o.pool} and c.tenant_id = t.tenant_id) as last_served
    from tenants t join platform.tenant tn on tn.id = t.tenant_id
   where t.tenant_id is not null and tn.state in ('active', 'suspended', 'offboarding')
),
picked as (
  select c.id, c.priority, e.last_served, c.not_before
    from eligible e
   cross join lateral (
     select w.id, w.priority, w.not_before
       from platform.work_item w
      where w.pool = ${o.pool} and w.tenant_id = e.tenant_id and w.state = 'ready'
        and w.kind = any(${kinds}::text[]) -- only kinds this deployment knows (rolling deploys)
        and w.not_before <= ${o.now}
        and ${letsRun('w', 'e.tstate', 'e.tmode')}
        and (w.ordering_key is null or (
               not exists (select 1 from platform.work_item k
                            where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                              and k.state = 'claimed')
           and not exists (select 1 from platform.work_item k
                            where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                              and k.state = 'ready' and k.id < w.id)))
      order by w.priority, w.not_before, w.id
      limit least(${o.perTenantPerRound}::int, e.room)
   ) c
  union all
  select x.id, x.priority, null::timestamptz, x.not_before
    from platform.work_item x join platform.tenant tn on tn.id = x.tenant_id
   where x.pool = ${o.pool} and x.state = 'claimed' and x.lease_until < ${o.now}
     and x.kind = any(${kinds}::text[])
     and tn.state in ('active', 'suspended', 'offboarding')
     and ${letsRun('x', 'tn.state', 'tn.mode')}
),
chosen as (
  select id from picked order by priority, last_served nulls first, not_before, id limit ${o.batch}
),
locked as (
  select w.id, w.state as was from platform.work_item w join chosen using (id)
   where (w.state = 'ready' and w.not_before <= ${o.now})
      or (w.state = 'claimed' and w.lease_until < ${o.now})
     for update of w skip locked
)
update platform.work_item w
   set state = 'claimed', attempt = w.attempt + 1, claimed_by = ${o.workerId}, claimed_at = ${o.now},
       lease_until = ${o.now}::timestamptz + make_interval(secs => coalesce(
         (select l.secs from unnest(${kinds}::text[], ${leases}::float8[]) as l(kind, secs) where l.kind = w.kind),
         ${o.defaultLeaseMs / 1000}::float8))
  from locked
 where w.id = locked.id
returning w.id, w.tenant_id, w.kind, w.attempt, w.ordering_key, w.drop_after, w.not_before,
          locked.was = 'claimed' as reclaimed`;
};
