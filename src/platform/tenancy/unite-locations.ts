// Which Locations are run by Unite, for the read before a clinic reopens (src/platform/restore/unite-read.ts) and for the opening
// itself (reminders-gate.ts). In its own small file, because the opening may import nothing that imports the lifecycle.
import { sql, type TenantTx } from '../db/index.ts';

/** Audit actions of that read: per Location, and for the whole run. */
export const UNITE_RESTORE_READ = 'unite.restore_read';
export const TENANT_UNITE_READ = 'tenant.unite_read';

/** The Locations of the transaction's tenant that are connected to Unite. */
export async function boundToUnite(tx: TenantTx): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select location_id as id from platform.location_booking_connection
     where state = 'active' and unite_connection_id is not null
     order by location_id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/**
 * Locations that are not on Unite now although their visits come from there: one of `known`, or one with a visit still to come
 * that is linked to a Unite appointment. Nothing can compare them, and staff could book over a visit made in Unite.
 */
export async function notOnUnite(tx: TenantTx, now: Date, known: readonly string[]): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select l.id from platform.location l
     where not exists (select 1 from platform.location_booking_connection b
                        where b.location_id = l.id and b.state = 'active' and b.unite_connection_id is not null)
       and (l.id = any(${[...known]}::uuid[])
            or exists (select 1 from platform.booking k join platform.booking_external_link x on x.booking_id = k.id
                        where k.location_id = l.id and k.status = 'booked' and k.ends_at > ${now}))
     order by l.id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}
