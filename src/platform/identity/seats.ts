// Staff seats (PADR-022, PADR-097; M11-03). A seat is a staff Membership that is active and not expired, or that still has
// an open invite (not used, not voided, not expired). Operator Memberships and service clients are never seats. The
// plan's `staff` cap blocks the NEXT seat only: a tenant moved to a smaller plan keeps everyone it has.
//
// The invite and the reactivation call `takeStaffSeat` inside the tenant transaction, AFTER the Membership row is made or
// locked, so lock order is always Membership row, then the seat lock. The per-tenant advisory lock makes the count and the
// insert one step: two invites at once cannot both take the last seat (the later one waits, then counts the earlier one).
import { sql, type TenantTx } from '../db/index.ts';
import { checkCap, enforce } from '../limits/index.ts';
import { limitsIn } from '../limits/resolver.ts';

/** Takes the tenant's seat lock until the transaction ends. */
export async function lockStaffSeats(tx: TenantTx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('staff-seats:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
}

/** Seats in use in the caller's tenant (row level security keeps it to this tenant), not counting `except`. */
export async function countStaffSeats(tx: TenantTx, now: Date, except?: string): Promise<number> {
  const r = await sql<{ n: string }>`
    select count(*)::text as n
    from iam.membership m
    where m.kind = 'staff'
      and (${except ?? null}::uuid is null or m.id <> ${except ?? null}::uuid)
      and (
        (m.status = 'active' and m.removed_at is null and (m.expires_at is null or m.expires_at > ${now}))
        or exists (
          select 1 from iam.membership_invite i
          where i.membership_id = m.id and i.tenant_id = m.tenant_id
            and i.used_at is null and i.voided_at is null and i.expires_at > ${now}
        )
      )`.execute(tx.db);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * One more seat for `membershipId` (just created or reactivated in this transaction). Refuses with `plan_limit_reached`
 * (field `staff`) when the other seats already fill the plan; the caller's transaction then rolls back.
 */
export async function takeStaffSeat(tx: TenantTx, now: Date, membershipId: string): Promise<void> {
  await lockStaffSeats(tx);
  const used = await countStaffSeats(tx, now, membershipId);
  enforce(checkCap(await limitsIn(tx), 'staff', used, 1));
}
