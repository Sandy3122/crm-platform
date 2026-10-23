// Reservation expiry (PADR-061, 05e §11.1): a pool (b) work item, due when the hold ends, marks the reservation
// expired and frees its slot. One item per reservation, enqueued in the same transaction as the reservation.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';

export const RESERVATION_EXPIRE_KIND = 'booking.reservation_expire';

export function enqueueReservationExpiry(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  args: { reservationId: string; expiresAt: Date; correlationId: string },
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: RESERVATION_EXPIRE_KIND,
    correlationId: args.correlationId,
    refType: 'slot_reservation',
    refId: args.reservationId,
    notBefore: args.expiresAt,
  });
}

export function reservationExpireKind(clock: Clock): WorkKind {
  return {
    name: RESERVATION_EXPIRE_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    // A late run is still correct (new bookings already ignore lapsed holds), so nothing is dropped.
    expiry: {
      kind: 'never',
      reason: 'expiring late is harmless; dropping it would leave a lapsed hold counted',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'slot_reservation' || !details.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const id = details.refId;
      return ctx.inTenant(async (tx) => {
        const now = clock.now();
        const r = await sql<{ state: string; expires_at: Date }>`
          select state, expires_at from platform.slot_reservation where id = ${id} for update`.execute(tx.db);
        const row = r.rows[0];
        // "record not found" is an error, not "nothing to do" (PADR-019)
        if (!row)
          return {
            status: 'dead' as const,
            errorCode: 'reservation_not_found',
          };
        if (row.state === 'active') {
          const due = new Date(row.expires_at);
          if (due > now) return { status: 'reschedule' as const, notBefore: due };
          await sql`update platform.slot_reservation set state = 'expired' where id = ${id}`.execute(tx.db);
          await sql`update platform.resource_occupancy set active = false where reservation_id = ${id}`.execute(
            tx.db,
          );
        }
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
